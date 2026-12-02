#!/usr/bin/env node
/**
 * 创建按量付费所需的 WEBAPP 应用（create-app）
 *
 * 为什么值得单独一个脚本：
 *   官方 onboarding 脚本 app.sh 的 build_create_application_request 表明，
 *   创建 WEBAPP 的 payload 只有：
 *     {"request":{"applicationType":"WEBAPP","createScene":"cli"}}
 *   **不需要应用公钥**——公钥是后续 createKeyConfirmPage 步骤才需要。
 *   所以不必等用户生成密钥对，可以先把应用建出来拿 appId，缩短关键路径。
 *
 * 安全边界：
 *   · 先查已有应用，避免重复创建（官方规则：创建结果不明时禁止自动重试）
 *   · appId 不是密钥，可以保存在本地状态文件里供后续步骤使用
 *   · 不请求、不生成、不保存应用私钥
 *
 * 用法：
 *   node scripts/prod/create-app.mjs            # 查重 + 创建
 *   node scripts/prod/create-app.mjs --check    # 只查，不创建
 */
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const STATE = path.join(ROOT, 'config', '.app-state.json');
const CHECK_ONLY = process.argv.includes('--check');

const G = '\x1b[32m', R = '\x1b[31m', Y = '\x1b[33m', C = '\x1b[36m', N = '\x1b[0m';
const ok = (m) => console.log(`  ${G}✓${N} ${m}`);
const bad = (m) => { console.log(`  ${R}✗ ${m}${N}`); process.exitCode = 1; };
const warn = (m) => console.log(`  ${Y}!${N} ${m}`);
const step = (m) => console.log(`\n${C}▸ ${m}${N}`);

function cli(args) {
  return execFileSync('alipay-cli', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}

function unwrap(raw) {
  const m = raw.match(/"text": "([\s\S]*?)",\s*\n/);
  const inner = m ? JSON.parse(`"${m[1]}"`) : raw;
  return JSON.parse(inner);
}

step('① 登录与权限');
try {
  const auth = JSON.parse(cli(['auth', 'status', '--json']));
  if (auth.data?.is_expired || !auth.data?.logged_in) {
    bad('CLI 会话已过期或未登录——先跑 alipay-cli auth login 完成设备流授权');
    process.exit(1);
  }
  ok(`已登录，scope=${auth.data.scope}`);
} catch (err) {
  bad(`登录态读取失败：${err.message}`);
  process.exit(1);
}

step('② 查询已有 WEBAPP 应用（避免重复创建）');
let apps = [];
try {
  const r = unwrap(cli(['mcp', 'call', 'apprelease.queryApplicationList',
    '-d', JSON.stringify({ request: { appTypes: ['WEBAPP'], pageSize: 10, pageNum: 1 } })]));
  if (!r.success) throw new Error(r.errorMessage || 'queryApplicationList 失败');
  apps = r.resultObj ?? [];
  ok(`已有 ${apps.length} 个 WEBAPP 应用`);
  for (const a of apps) {
    console.log(`      appId=${a.appId}  status=${a.appStatus ?? a.status ?? '未知'}  name=${a.appName ?? ''}`);
  }
} catch (err) {
  bad(`应用列表查询失败：${err.message}（查询失败不能当空列表，禁止盲目创建）`);
  process.exit(1);
}

const online = apps.filter((a) => /ON_LINE|ONLINE|已上线/i.test(String(a.appStatus ?? a.status ?? '')));
const usable = online.length ? online : apps;
if (usable.length) {
  const app = usable[0];
  fs.writeFileSync(STATE, `${JSON.stringify({ appId: app.appId, appType: 'WEBAPP', source: 'existing', updatedAt: new Date().toISOString() }, null, 2)}\n`, { mode: 0o600 });
  ok(`复用已有应用：${app.appId}（已写入 ${path.relative(ROOT, STATE)}）`);
  process.exit(0);
}

if (CHECK_ONLY) {
  warn('没有已有应用；--check 模式不创建');
  process.exit(0);
}

step('③ 创建 WEBAPP 应用');
try {
  // 官方 app.sh 的 build_create_application_request 原样：
  //   {request:{applicationType:"WEBAPP", createScene:"cli"}}
  const r = unwrap(cli(['mcp', 'call', 'apprelease.createApplication',
    '-d', JSON.stringify({ request: { applicationType: 'WEBAPP', createScene: 'cli' } })]));
  if (!r.success) throw new Error(r.errorMessage || 'createApplication 失败');
  const appId = r.resultObj?.appId ?? r.data?.appId;
  if (!appId) throw new Error('响应成功但未解析到 appId——结果不明，禁止自动重复创建');
  fs.writeFileSync(STATE, `${JSON.stringify({ appId, appType: 'WEBAPP', source: 'created', updatedAt: new Date().toISOString() }, null, 2)}\n`, { mode: 0o600 });
  ok(`应用创建成功：${appId}`);
  ok(`已写入 ${path.relative(ROOT, STATE)}（权限 0600）`);
  console.log(`\n下一步：用户生成密钥对并提供【应用公钥】→ createKeyConfirmPage → queryApplicationSecurityKey`);
} catch (err) {
  bad(`应用创建失败：${err.message}`);
  process.exit(1);
}
