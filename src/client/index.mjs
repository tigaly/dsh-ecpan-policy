import { EcpanPolicyPanel } from './panel.mjs';
import { en, NS, zh } from './locales.mjs';
import { TYPERT_REMOTE } from './remote-contribution.mjs';

export const inject = ['remote', 'slots', 'locale'];
export const BUNDLE = '@tigaly/dsh-ecpan-policy';
/**
 * 云空间页（`@tigaly/dsh-ecpan-cloud`）给策略面板留的子 slot。
 *
 * 两边靠**同一个字符串**相遇：云空间页声明这个子 slot 并 `renderSlot` 它，本包把同一块
 * 面板注册进去。谁也不 import 谁的 Client 模块；没装云空间时这条注入只是 pending，
 * 对 Cordis 无害、不是错误。
 */
export const ECPAN_CLOUD_POLICY_SLOT = 'ecpan-cloud.policy';

function registerPanel(scope, remote, mounted) {
  const injectProps = () => ({ remote, mounted });
  const stops = [
    // 唯一的出口：左侧「云空间」页。策略配置（云空间账号、人与群白名单）属于云空间这一个
    // 面，插件详情页不再重复渲染一份——两处同时可编辑时，用户看到的是"同一个开关出现在
    // 两个地方"，改哪一处都像没生效。面板、Remote、策略模型仍只有一份，这里只是它唯一的
    // 渲染位置。
    scope.slots.inject(ECPAN_CLOUD_POLICY_SLOT, () => scope.slots.register({
      name: ECPAN_CLOUD_POLICY_SLOT,
      locale: NS,
      inject: injectProps,
    }, EcpanPolicyPanel)),
  ];
  // 仍然对外只暴露**一个** disposer：调用方（和既有测试）把它当成"这一个面板的清理"，
  // 多返回一个函数会静默漏掉清理。
  return () => {
    for (const stop of stops) {
      try {
        stop?.();
      } catch { /* 清理失败不该让面板继续挂在页面上 */ }
    }
  };
}

/**
 * 面板入口。
 *
 * `ctx.remote.$mount(TYPERT_REMOTE)` 是官方约定的挂载方式
 * （`dsh-client-ui-im-connector/src/client/mount.ts:91-95`）。挂载失败不得拖垮
 * 面板：面板会渲染"Host 未暴露策略 Remote"，而不是白屏或假数据。
 */
export async function apply(ctx) {
  ctx.effect(() => ctx.locale.register(NS, { en, zh }), 'ecpan-policy-ui: dictionaries');

  try {
    const dispose = await ctx.remote.$mount(TYPERT_REMOTE);
    ctx.effect(() => dispose, 'ecpan-policy-ui: remote');
    let registered = false;
    // $mount 创建的是嵌套服务 remote.ecpanPolicy，而当前 Context 只声明了
    // `remote`。必须在显式 inject 嵌套服务的 Context 中读取；直接在面板
    // render 里读 ctx.remote.ecpanPolicy 会被 Cordis 拒绝，再被 Slot 隔离。
    await ctx.inject(['remote.ecpanPolicy', 'slots'], (scoped) => {
      const policy = scoped.get('remote.ecpanPolicy');
      if (!policy || typeof policy !== 'object') return;
      registerPanel(scoped, { ecpanPolicy: policy }, true);
      registered = true;
    });
    if (registered) return;
  } catch (error) {
    ctx.logger?.warn?.('[ecpan-policy] Remote 挂载失败，面板只显示提示', error);
  }

  registerPanel(ctx, {}, false);
}

export { EcpanPolicyPanel } from './panel.mjs';
export { en, NS, zh, translator } from './locales.mjs';
export { TYPERT_REMOTE } from './remote-contribution.mjs';
