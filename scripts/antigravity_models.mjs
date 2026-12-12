import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {antigravityRuntime} from '@botiverse/oar/runtimes/antigravity';

export async function antigravityInstallation() {
  const result = await antigravityRuntime.installation({timeoutMs: 10000});
  if (result.kind === 'available') return result;
  throw new Error(result.kind === 'not_found' ? 'oar_antigravity_missing' : 'oar_antigravity_incompatible');
}

async function optionalFile(action) {
  try { return await action(); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
}

export async function prepareAntigravityEnv(privateRoot, {mcpServers = []} = {}) {
  const home = path.join(privateRoot, 'home');
  const gemini = path.join(home, '.gemini');
  const profile = path.join(gemini, 'antigravity-cli');
  const source = path.resolve(process.env.GEMINI_HOME || path.join(os.homedir(), '.gemini'), 'antigravity-cli');
  await fs.mkdir(profile, {recursive: true, mode: 0o700});
  const text = await optionalFile(() => fs.readFile(path.join(source, 'settings.json'), 'utf8'));
  const saved = text ? JSON.parse(text) : {};
  const settings = Object.fromEntries(['modelProvider', 'model', 'effort', 'gcp', 'customModelsConfig']
    .filter(key => Object.hasOwn(saved, key)).map(key => [key, saved[key]]));
  settings.permissions = {
    deny: ['command(*)', 'read_file(*)', 'write_file(*)', 'read_url(*)', 'execute_url(*)',
      ...(mcpServers.length ? [] : ['mcp(*)'])],
    allow: mcpServers.map(name => `mcp(${name}/*)`),
  };
  await fs.writeFile(path.join(profile, 'settings.json'), JSON.stringify(settings), {mode: 0o600});
  for (const name of ['antigravity-oauth-token', 'cache/acp-auth-state.json']) {
    const dest = path.join(profile, name);
    await fs.mkdir(path.dirname(dest), {recursive: true, mode: 0o700});
    await optionalFile(async () => {
      await fs.copyFile(path.join(source, name), dest);
      await fs.chmod(dest, 0o600);
    });
  }
  const usesKeychain = settings.modelProvider !== 'gemini' || (mcpServers.includes('nr_web') && !process.env.DEEPSEEK_API_KEY);
  if (process.platform === 'darwin' && usesKeychain) {
    const login = path.join('Library', 'Keychains', 'login.keychain-db');
    const native = path.join(os.homedir(), login);
    await optionalFile(async () => {
      await fs.access(native);
      const link = path.join(home, login);
      await fs.mkdir(path.dirname(link), {recursive: true, mode: 0o700});
      await fs.symlink(native, link);
    });
  }
  return {HOME: home, USERPROFILE: home, GEMINI_HOME: gemini, XDG_CONFIG_HOME: path.join(home, '.config'),
    XDG_DATA_HOME: path.join(home, '.local', 'share'), XDG_CACHE_HOME: path.join(home, '.cache'),
    XDG_STATE_HOME: path.join(home, '.local', 'state'), AGY_CLI_DISABLE_AUTO_UPDATE: 'true'};
}

export async function prepareAntigravityWorkspace(directory) {
  const cwd = path.join(directory, 'workspace');
  const git = path.join(cwd, '.git');
  await fs.mkdir(path.join(git, 'objects'), {recursive: true, mode: 0o700});
  await fs.mkdir(path.join(git, 'refs', 'heads'), {recursive: true, mode: 0o700});
  await fs.writeFile(path.join(git, 'HEAD'), 'ref: refs/heads/main\n', {mode: 0o600});
  return cwd;
}

async function query(directory) {
  const installation = await antigravityInstallation();
  const env = await prepareAntigravityEnv(directory);
  const cwd = await prepareAntigravityWorkspace(directory);
  const result = await antigravityRuntime.listModels(installation, {cwd, env, timeoutMs: 30000});
  if (result.kind === 'unauthenticated') throw new Error('oar_antigravity_auth');
  if (result.kind !== 'ok') throw new Error('oar_antigravity_incompatible');
  const options = result.models.filter(model => !model.disabled).map(model => ({
    provider: 'antigravity', value: model.id, label: model.displayName || model.id,
    reasoning_efforts: model.effortLevels || [],
    ...(model.defaultEffort ? {default_reasoning: model.defaultEffort} : {}),
  }));
  return {options, error: '', notice: options.length ? '' : '当前 Antigravity 账户没有可用模型。'};
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  for (const signal of ['SIGTERM', 'SIGINT']) process.once(signal, () => process.exit(1));
  let raw = '';
  for await (const chunk of process.stdin) raw += chunk;
  try { console.log(JSON.stringify(await query(JSON.parse(raw).temp_dir))); }
  catch (error) {
    const errors = {
      oar_antigravity_missing: '未找到 Antigravity CLI。请安装 agy，或用 OAR_ANTIGRAVITY_BIN 指定可执行文件。',
      oar_antigravity_incompatible: '无法读取 Antigravity 目录，请确认 agy 版本为 1.5.0 或更高且支持 ACP。',
      oar_antigravity_auth: '请在本机 agy 登录后刷新模型目录。',
    };
    const code = Object.hasOwn(errors, error.message) ? error.message : 'oar_antigravity_catalog_failed';
    console.log(JSON.stringify({options: [], error: code, notice: errors[code] || '读取 Antigravity 模型失败，请检查本机登录和网络后重试。'}));
  }
}
