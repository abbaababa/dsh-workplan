// 11.0.0 插件入口（兼容壳）：只做重新导出，真正实现在 src/v10/host.ts。
//
// 为什么保留这个文件：
//   - package.json 的 main/exports 指向 lib/host.js，宿主与进程内的旧加载器
//     都按这个路径找插件入口，路径一改就会“插件加载不到”；
//   - 旧回归测试也按 `lib/host.js` 取 apply / PROMPT_SECTION / toolAdmittedFor。
//
// 纪律：所有业务都在 v10；这里不写任何逻辑、不读配置、不建服务，
// 只把入口契约原样转交，保证“改入口文件”永远不会改变行为。

export {
  apply,
  name,
  inject,
  meta,
  PLUGIN_VERSION,
  PROMPT_ORDER,
  PROMPT_SECTION,
  toolAdmittedFor,
} from './v10/host.js';
