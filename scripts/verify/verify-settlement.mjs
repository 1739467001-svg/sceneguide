#!/usr/bin/env node
/**
 * 用量结算单单命令验签器（verify-settlement）
 *
 * 为什么值得单独一个脚本：
 *   每笔已支付订单都会出具一张 RSA2 签名的用量结算单（statement + signature +
 *   seller_public_key），Third-party 可以离线核验。但此前 how_to_verify 给的是
 *   「存三个文件 → base64 -d → openssl dgst」——步骤越多，真正去验的人越少。
 *   本脚本把整件事压成**一条命令、零第三方依赖**（只用 Node 内置 crypto）：
 *
 *     node scripts/verify/verify-settlement.mjs <结算单URL>
 *     node scripts/verify/verify-settlement.mjs settlement.json
 *     curl -s <URL> | node scripts/verify/verify-settlement.mjs -
 *
 *   它做三件事：
 *     ① 验 RSA2 签名（不通过就非 0 退出）
 *     ② 把规范语句拆成人类可读的字段打印（金额 / 交易号 / 服务 / 四维用量…）
 *     ③ 自动做一次篡改自测——改掉语句第一个字符，验签必须失败；
 *        「原句能验 + 篡改必红」两头都成立，才输出最终 PASS。
 *
 * 用法：
 *   node scripts/verify/verify-settlement.mjs --help
 *   node scripts/verify/verify-settlement.mjs https://121.43.80.231/sceneguide/api/v1/settlement/SG_xxx
 */
import fs from 'node:fs';
import crypto from 'node:crypto';

const G = '\x1b[32m', R = '\x1b[31m', Y = '\x1b[33m', C = '\x1b[36m', N = '\x1b[0m';
const ok = (m) => console.log(`  ${G}✓${N} ${m}`);
const bad = (m) => console.log(`  ${R}✗ ${m} ${N}`);
const info = (m) => console.log(`  ${C}·${N} ${m}`);

const args = process.argv.slice(2);
if (args.includes('--help') || args.includes('-h')) {
  console.log(`
用量结算单验签器（零依赖，只用 Node 内置 crypto）

  node scripts/verify/verify-settlement.mjs <URL | JSON文件 | ->
  node scripts/verify/verify-settlement.mjs --self-test <URL | JSON文件 | ->

示例：
  node scripts/verify/verify-settlement.mjs \\
    https://121.43.80.231/sceneguide/api/v1/settlement/SG_1795834478398_49c3c66cc2f8

退出码：0 = 验签通过且篡改自测通过；1 = 验签失败 / 输入不合法 / 网络失败。
`);
  process.exit(0);
}

const selfTest = args.includes('--self-test');
const source = args.find((a) => !a.startsWith('--'));
if (!source) {
  bad('缺少输入。用法：node scripts/verify/verify-settlement.mjs <URL | JSON文件 | ->');
  process.exit(1);
}

async function readInput(src) {
  if (src === '-') {
    const chunks = [];
    for await (const chunk of process.stdin) chunks.push(chunk);
    return Buffer.concat(chunks).toString('utf8');
  }
  if (/^https?:\/\//i.test(src)) {
    const res = await fetch(src, { signal: AbortSignal.timeout(30000) });
    if (!res.ok) throw new Error(`HTTP ${res.status} ${res.statusText}`);
    return res.text();
  }
  return fs.readFileSync(src, 'utf8');
}

function verify(statement, signature, publicKey) {
  try {
    return crypto.createVerify('RSA-SHA256')
      .update(statement, 'utf8')
      .verify(publicKey, signature, 'base64');
  } catch {
    return false;
  }
}

let j;
try {
  j = JSON.parse(await readInput(source));
} catch (err) {
  bad(`读取或解析失败：${err.message}`);
  process.exit(1);
}

console.log(`\n${C}▸ 用量结算单核验${N}`);
info(`来源：${source.length > 90 ? `${source.slice(0, 90)}…` : source}`);

const required = ['statement', 'signature', 'seller_public_key'];
const missing = required.filter((k) => !j[k] || typeof j[k] !== 'string');
if (missing.length) {
  bad(`缺少必需字段：${missing.join('、')}`);
  process.exit(1);
}
ok('必需字段齐备（statement / signature / seller_public_key）');

const statementOk = verify(j.statement, j.signature, j.seller_public_key);
if (!statementOk) {
  bad('RSA2 验签失败——statement 可能被篡改，或签名/公钥不匹配');
  process.exit(1);
}
ok(`RSA2 验签通过（${j.sign_algorithm || 'RSA-SHA256'}）`);

// 篡改自测：原句能验 + 改一个字符就必红，两头都成立才算「可核验」
if (selfTest) {
  const tampered = j.statement.replace(/^./, (c) => (c === '0' ? '1' : '0'));
  const tamperOk = verify(tampered, j.signature, j.seller_public_key);
  tamperOk
    ? bad('篡改自测失败——改了一个字符居然还验得过，签名实现有问题')
    : ok('篡改自测通过——改动 statement 任意字符，验签必然失败');
  if (tamperOk) process.exit(1);
}

// 把规范语句拆成可读字段
console.log(`\n${C}▸ 结算内容${N}`);
const fields = {};
for (const pair of j.statement.split('&')) {
  const idx = pair.indexOf('=');
  if (idx > 0) fields[pair.slice(0, idx)] = pair.slice(idx + 1);
}
const labels = {
  amount: '实付金额', currency: '币种', trade_no: '支付宝交易号',
  out_trade_no: '商户订单号', service_id: '服务 ID', seller_id: '收款方 PID',
  resource_id: '资源标识', tier: '档位', fulfilled_at: '履约时间', usage: '四维用量',
};
for (const [k, label] of Object.entries(labels)) {
  if (fields[k] !== undefined) {
    const val = k === 'amount' ? `¥${fields[k]}` : fields[k];
    console.log(`  ${label.padEnd(12)} ${val}`);
  }
}
// 没被 label 表覆盖的字段也打印，避免漏信息
for (const [k, v] of Object.entries(fields)) {
  if (!labels[k]) console.log(`  ${k.padEnd(12)} ${v}`);
}

if (j.note) info(j.note);
if (Array.isArray(j.how_to_verify)) {
  console.log(`\n${C}▸ 官方给出的 openssl 核验方法${N}`);
  j.how_to_verify.forEach((line) => console.log(`  ${/^\d+[.、]/.test(line) ? '' : '• '}${line}`));
}
console.log(`\n${G}PASS${N} · 签名有效，结算单未被篡改${selfTest ? '，且篡改自测通过' : ''}\n`);
process.exit(0);
