// 11.5.0 插件入口（稳定路径）：只做重新导出，真正实现在 src/engine/host.ts。

export {
  apply,
  name,
  inject,
  meta,
  PLUGIN_VERSION,
  PROMPT_ORDER,
  PROMPT_SECTION,
  toolAdmittedFor,
} from './engine/host.js';
