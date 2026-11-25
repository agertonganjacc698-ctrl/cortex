/**
 * dsh #42 适配：给 extension bridge 补上 `settings.register / settings.get`。
 *
 * dsh 的 #42 是把设置服务的 register/get 补回，让旧插件继续用。pi 的 bridge 只有
 * `registerFlag / getFlag`，所以从 dsh 移植过来的扩展会调不到 `settings`。
 * 这里在运行时挂一层别名，不改引擎产物：任何 provider、任何引擎版本都跟着走。
 *
 * 用法（移植插件内）：`bridge.settings.register('my-flag', { type: 'boolean', default: false })`
 */

export const SETTINGS_SHIM_MARKER = '[cortex-settings-shim]';

export default async function cortexSettingsShim(bridge) {
  if (bridge.settings && typeof bridge.settings.register === 'function') return;

  const shim = {
    register(name, options = {}) {
      const type = options.type === 'boolean' ? 'boolean' : 'string';
      bridge.registerFlag(name, {
        ...(options.description ? { description: options.description } : {}),
        type,
        ...(options.default === undefined ? {} : { default: options.default }),
      });
    },
    get(name) {
      return bridge.getFlag(name);
    },
  };

  try {
    bridge.settings = shim;
  } catch (error) {
    console.error(`${SETTINGS_SHIM_MARKER} 无法写入 bridge.settings: ${error?.message || error}`);
  }
}
