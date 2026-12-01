#!/usr/bin/env node
/**
 * 爬虫防线契约（E.114）：伪装爬虫 444 → abuse log → fail2ban 自动封禁 → 官方白名单防误封
 *
 * 为什么要有
 * ----------
 * E.114 修的 bug 恰恰证明"这条链上任何一环被改坏都不报错、只是静默失效"：
 *   abuse log 写入条件只由 bad_ua 触发 → 伪装爬虫 444 了却不落日志 →
 *   fail2ban 的 fake_crawler=1 正则一直是死代码（潜伏数月，实测 108 行日志 0 条命中）。
 * 链路要么全绿要么静默烂——只能靠断言钉住每一环：
 *
 *   nginx 444（claims/fake map）→ abuse log（is_abuse 三信号）→
 *   fail2ban 正则（filter 可读）→ 封禁豁免（ignoreip 白名单与 geo 同源）
 *
 * 断言
 * ----
 *   1. security.conf 三方副本一致（tools/nginx == deploy/hardening，防只改一处）
 *   2. $qtvq_is_abuse 是三信号拼 key map（单输入形态=E.114 的 bug 复发）
 *   3. claims map：UA 级放行的（360/搜狗/神马）不在；IP 校验的（百度/Google/Bing）必须在
 *   4. geo 白名单 default 0（缺了=全体放行，注释里警告过的安全前提）且所有值=1 的段合法
 *   5. fail2ban ignoreip 生成物：与 geo 值=1 段完全同源 + 内网段重写（jail 级覆盖 DEFAULT）
 *   6. sync-crawler-ips.mjs 保留 --fail2ban-only 生成器（防重构丢失）
 *   7. fail2ban 过滤器正则含 fake_crawler=1 / honeypot=1（喂日志的下游必须存在）
 */
import fs from 'node:fs';
import path from 'node:path';

const ROOT = process.cwd();
const problems = [];
const hints = [];

const read = (rel) => {
  const full = path.join(ROOT, rel);
  if (!fs.existsSync(full)) {
    problems.push(`找不到 ${rel} —— 路径被移动了？本检查器需同步更新`);
    return '';
  }
  return fs.readFileSync(full, 'utf8');
};

const SECURITY_TOOLS = read('tools/nginx/qtvq-security.conf');
const SECURITY_DEPLOY = read('deploy/hardening/nginx/qtvq-security.conf');
const GEO_TOOLS = read('tools/nginx/qtvq-crawlers.geo.conf');
const GEO_DEPLOY = read('deploy/hardening/nginx/qtvq-crawlers.geo.conf');
const F2B_WHITELIST = read('deploy/hardening/fail2ban/jail.d/00-qtvq-crawler-whitelist.local');
const SYNC_SCRIPT = read('tools/scripts/sync-crawler-ips.mjs');
const FILTER_HONEYPOT = read('deploy/hardening/fail2ban/filter.d/qtvq-honeypot.conf');
const FILTER_NGINX = read('deploy/hardening/fail2ban/filter.d/qtvq-nginx.conf');

if (problems.length) {
  console.error(`[check-crawler-defenses] ❌ 文件缺失：`);
  for (const p of problems) console.error('  ' + p);
  process.exit(1);
}

// ── 1. security.conf 副本一致（改一处必须同步另一处，git 里两份都在）──
if (SECURITY_TOOLS !== SECURITY_DEPLOY) {
  problems.push('tools/nginx/qtvq-security.conf 与 deploy/hardening/nginx/qtvq-security.conf 不一致 —— 改了 nginx 配置必须同步两份副本（deploy/hardening 是部署正本、tools/nginx 是运维查阅副本）');
}
if (GEO_TOOLS !== GEO_DEPLOY) {
  problems.push('tools/nginx/qtvq-crawlers.geo.conf 与 deploy/hardening/nginx/qtvq-crawlers.geo.conf 不一致');
}

// ── 2. is_abuse 三信号合一（E.114 核心：单输入形态就是那次 bug）──
if (!SECURITY_TOOLS.includes('"$qtvq_bad_ua:$qtvq_honeypot:$qtvq_fake_crawler" $qtvq_is_abuse')) {
  problems.push('security.conf 的 $qtvq_is_abuse 不是三信号拼 key map —— 回退成单输入（如 map $qtvq_bad_ua $qtvq_is_abuse）= E.114 的 bug 复发：伪装爬虫/蜜罐命中 444 不落 abuse log，fail2ban 看不见');
}
if (!/"0:0:0" 0;/.test(SECURITY_TOOLS) || !/default\s+1;/.test(SECURITY_TOOLS)) {
  problems.push('security.conf 的 $qtvq_is_abuse 缺 "0:0:0" 0 / default 1 —— 组合 map 的判定值不完整');
}

// ── 3. claims map 口径：UA 级放行的不在名单，IP 校验的必须在 ──
const claimsBlock = SECURITY_TOOLS.match(/map \$http_user_agent \$qtvq_claims_crawler \{([\s\S]*?)\n\}/);
if (!claimsBlock) {
  problems.push('security.conf 里找不到 $qtvq_claims_crawler map —— 整条伪装爬虫判定链的头没了');
} else {
  const body = claimsBlock[1];
  for (const ua of ['360Spider|HaoSouSpider', 'Sogou web spider', 'YisouSpider']) {
    if (body.includes(ua)) {
      problems.push(`claims map 重新收编了 ${ua} —— E.113/E.114 决策是 UA 级放行（官方 IP 名单不公开稳定，IP 校验=永远 444 真蜘蛛，与 robots.txt Allow / 矛盾）。如需回退须同时改 robots.txt 与 E.113/E.114 决策记录`);
    }
  }
  for (const ua of ['Baiduspider', 'Googlebot', 'bingbot']) {
    if (!body.includes(ua)) {
      problems.push(`claims map 缺 ${ua} —— 有官方 IP 名单的引擎必须保留 IP 校验（伪装它们 UA 的请求靠这条 444）`);
    }
  }
}
if (!SECURITY_TOOLS.includes('map "$qtvq_claims_crawler:$qtvq_crawler_ok" $qtvq_fake_crawler')) {
  problems.push('security.conf 缺 fake_crawler 组合判定 map（claims:ok 拼 key）—— nginx 444 层没了');
}

// ── 4. geo 白名单：default 0 是安全前提；值=1 的段必须合法 ──
if (!/geo \$qtvq_crawler_ok \{\s*\n\s*default 0;/.test(GEO_DEPLOY)) {
  problems.push('geo 白名单缺 default 0 —— 没有它，map 默认值行为反转，真爬虫和伪装者一起放行（文件头注释警告过的前提）');
}
const geoOk = new Set();
for (const m of GEO_DEPLOY.matchAll(/^\s*([\d.]+\/\d+)\s+1;\s*$/gm)) {
  const cidr = m[1];
  const [ip, bitsStr] = cidr.split('/');
  const oct = ip.split('.').map(Number);
  const bits = Number(bitsStr);
  const valid =
    oct.length === 4 &&
    oct.every((n) => Number.isInteger(n) && n >= 0 && n <= 255) &&
    Number.isInteger(bits) &&
    bits >= 8 &&
    bits <= 32;
  if (!valid) problems.push(`geo 白名单里的 ${cidr} 不是合法 IPv4 CIDR`);
  geoOk.add(cidr);
}
if (geoOk.size === 0) problems.push('geo 白名单里没有「值=1」的段 —— 白名单空了，所有自称爬虫的请求都会被 444');

// ── 5. fail2ban ignoreip 与 geo 同源 + 内网段重写 ──
const REQUIRED_PRIVATE = ['127.0.0.1/8', '::1', '10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16'];
for (const jail of ['qtvq-nginx', 'qtvq-honeypot']) {
  const sec = F2B_WHITELIST.match(new RegExp(`\\[${jail}\\]\\s*\\nignoreip = (.+)`));
  if (!sec) {
    problems.push(`fail2ban 白名单缺 [${jail}] 段或 ignoreip 行 —— 重新生成：node tools/scripts/sync-crawler-ips.mjs --fail2ban-only --write --deploy`);
    continue;
  }
  const list = new Set(sec[1].trim().split(/\s+/));
  for (const p of REQUIRED_PRIVATE) {
    if (!list.has(p)) problems.push(`[${jail}] 的 ignoreip 缺内网段 ${p} —— jail 级 ignoreip 整体覆盖 [DEFAULT]，漏写=内网监控/部署脚本失去豁免`);
  }
  for (const cidr of geoOk) {
    if (!list.has(cidr)) problems.push(`[${jail}] 的 ignoreip 缺 ${cidr} —— geo 白名单与 fail2ban 豁免名单脱钩（单一事实源原则）`);
  }
  // 反向：fail2ban 里有而 geo 判 0 的段（如 52.167.0.0/16 占位）不该进豁免
  for (const cidr of list) {
    if (!/^\d+\.\d+\.\d+\.\d+\/\d+$/.test(cidr)) continue; // ::1 等
    if (!geoOk.has(cidr) && !REQUIRED_PRIVATE.includes(cidr)) {
      problems.push(`[${jail}] 的 ignoreip 有 ${cidr}，但 geo 白名单里它不是判 1 段 —— 豁免名单混入了未审计来源`);
    }
  }
}

// ── 6. 生成器还在（防未来重构把 --fail2ban-only 丢掉）──
if (!SYNC_SCRIPT.includes('--fail2ban-only') || !SYNC_SCRIPT.includes('buildFail2banWhitelist')) {
  problems.push('sync-crawler-ips.mjs 丢了 --fail2ban-only / buildFail2banWhitelist —— 白名单从此无法与 geo 同源再生成，改 geo 会静默脱钩');
}

// ── 7. fail2ban 过滤器正则（下游消费者必须还在）──
for (const [name, content] of [['qtvq-honeypot', FILTER_HONEYPOT], ['qtvq-nginx', FILTER_NGINX]]) {
  if (!content.includes('fake_crawler=1')) {
    problems.push(`filter.d/${name}.conf 丢了 fake_crawler=1 正则 —— abuse log 里这类行无人消费，封禁链断`);
  }
  if (name === 'qtvq-honeypot' && !content.includes('honeypot=1')) {
    problems.push('filter.d/qtvq-honeypot.conf 丢了 honeypot=1 正则');
  }
}

if (problems.length === 0) {
  console.log(
    `[check-crawler-defenses] ✅ 爬虫防线 7 组断言全过（副本一致/三信号日志/claims 口径 ${geoOk.size} 个官方段/ignoreip 同源/生成器在/过滤器正则在）`,
  );
  process.exit(0);
}

console.error(`[check-crawler-defenses] ❌ ${problems.length} 处不符合：`);
for (const p of problems) console.error('  ' + p);
process.exit(1);
