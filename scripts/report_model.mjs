import os from 'node:os';
import path from 'node:path';

async function query(request, ModelRuntime, getSupportedThinkingLevels) {
  if (request.action === 'antigravity_report_models') {
    const {getBuiltinModels} = await import('@earendil-works/pi-ai/providers/all');
    const models = [...getBuiltinModels('google'), ...getBuiltinModels('anthropic')].filter(model =>
      (model.provider === 'google' ? model.id.startsWith('gemini-') : model.id.startsWith('claude-')) &&
      Number.isSafeInteger(model.contextWindow) && model.contextWindow >= 8192 &&
      Number.isSafeInteger(model.maxTokens) && model.maxTokens > 0);
    return Object.fromEntries(models.map(model => [model.id, {
      contextWindow: model.contextWindow, maxTokens: model.maxTokens,
    }]));
  }
  if (!['catalog', 'metadata'].includes(request.action) ||
      (request.action === 'metadata' && (!request.provider || !request.model))) throw new Error();
  const source = process.env.NEWS_READER_PI_AGENT_DIR || process.env.PI_CODING_AGENT_DIR || path.join(os.homedir(), '.pi', 'agent');
  const models = await ModelRuntime.create({authPath:path.join(source,'auth.json'), modelsPath:path.join(source,'models.json'), allowModelNetwork:false});
  if (request.action === 'catalog') {
    const available = await models.getAvailable();
    return {error:'',notice:available.length ? '' : '暂无可用模型，请先登录 Pi 或配置 API 密钥。',options:available.map(model=>({value:model.id, provider:model.provider,
      label:model.id, cost:model.cost, reasoning_efforts:getSupportedThinkingLevels(model)}))};
  }
  const model = models.getModel(request.provider,request.model);
  if (!model) throw new Error();
  return {contextWindow:model.contextWindow,maxTokens:model.maxTokens,reasoning_efforts:getSupportedThinkingLevels(model)};
}

let dependenciesReady = false;
try {
  const {getSupportedThinkingLevels} = await import('@earendil-works/pi-ai');
  const {ModelRuntime} = await import(new URL('./core/model-runtime.js', import.meta.resolve('@earendil-works/pi-coding-agent')));
  dependenciesReady = true;
  let input = '';
  for await (const chunk of process.stdin) {
    input += chunk;
    if (input.length > 16 * 1024 * 1024) throw new Error();
  }
  const data = await query(JSON.parse(input), ModelRuntime, getSupportedThinkingLevels);
  process.stdout.write(JSON.stringify(data)+'\n');
} catch (error) {
  const code = dependenciesReady && error.code !== 'ERR_MODULE_NOT_FOUND' ? 'report_model_failed' : 'report_model_dependencies_missing';
  process.stdout.write(JSON.stringify({type:'oar_result',outcome:'failed',error:code})+'\n');
  process.exitCode = 1;
}
