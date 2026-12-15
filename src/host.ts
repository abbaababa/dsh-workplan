// 12.1.0 插件稳定导出入口：真正实现位于 src/service/host.ts。

export {
  apply,
  name,
  inject,
  meta,
  PLUGIN_VERSION,
  PROMPT_ORDER,
  PROMPT_SECTION,
  toolAdmittedFor,
} from './service/host.js';
