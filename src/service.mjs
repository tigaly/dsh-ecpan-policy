import {
  normalizeChatKey,
  policyError,
  publicPolicyRecord,
  validatePolicyPatch,
} from './policy.mjs';
import { createDirectoryFacade } from './directory.mjs';

/** §2.1：policy 侧准入契约版本（connector 握手要求 admission === true 且该值 === 1）。 */
export const ECPAN_ADMISSION_CONTRACT_VERSION = 1;

/**
 * `ctx.ecpanPolicy`：面板与其它 Host 插件唯一的读写入口。
 *
 * 策略读写与目录方法都在这里做输入校验，非法输入抛带 `code` 的 `TypeError`，不静默丢弃：
 * 一个"看起来保存成功"的非法写入比报错危险得多。
 *
 * 0.2.0 起同时是 connector 的入站准入数据源：`admission` / `admissionContractVersion` /
 * `admissionSnapshot()` / `onChange(listener)` 为跨包契约成员，**不进** Remote wire 方法表。
 *
 * @param {{
 *   store: object,
 *   version?: number,
 *   ecpanClient?: object|Function,
 *   logger?: object,
 *   connectorGate?: () => 'supported'|'unsupported'|'absent',
 * }} options - 策略存储、只读目录与连接器能力探测。
 */
export function createPolicyService({ store, version = 1, ecpanClient, logger, connectorGate }) {
  const directory = createDirectoryFacade({ client: ecpanClient, logger });
  function key(value) {
    return normalizeChatKey(value);
  }

  function readRevision() {
    try {
      return Number.isSafeInteger(store?.revision) ? store.revision : 0;
    } catch {
      return 0;
    }
  }

  /** 连接器是否支持策略闸门；探测失败一律视为 absent。 */
  function gateState() {
    try {
      const value = typeof connectorGate === 'function' ? connectorGate() : undefined;
      return value === 'supported' || value === 'unsupported' ? value : 'absent';
    } catch {
      return 'absent';
    }
  }

  return {
    /** 能力标志：旧版 0.1.10 没有该字段；必须为布尔字面量 true。 */
    admission: true,
    /** 握手版本：connector 要求 === 1。 */
    admissionContractVersion: ECPAN_ADMISSION_CONTRACT_VERSION,

    /**
     * 同步、永不抛的准入快照：`store.list()` 的公开记录（chatKey 升序）。
     * store 已关闭或 `list()` 抛错时返回 records: []（fail-closed，不回落旧名单）。
     * 不做任何过滤/准入求值——过滤是 connector 的 `policySourcesForBot`。
     */
    admissionSnapshot() {
      const revision = readRevision();
      try {
        const records = store.list();
        return { version: 1, revision: readRevision(), records: Array.isArray(records) ? records : [] };
      } catch {
        return { version: 1, revision, records: [] };
      }
    },

    /**
     * 订阅策略变更（reason: 'set' | 'remove' | 'hydrate'）。不重放当前状态；
     * 调用方先 onChange 再 admissionSnapshot()。返回幂等退订函数。
     */
    onChange(listener) {
      if (typeof listener !== 'function') {
        throw policyError('ecpan-policy-invalid', 'onChange 的监听器必须是函数。');
      }
      return store.onChange(listener);
    },

    /** 读取一条聊天；未配置返回 null（调用方按 fail-closed 处理）。 */
    get(chatKey) {
      const record = store.get(key(chatKey));
      return record === null ? null : publicPolicyRecord(key(chatKey), record);
    },

    /** 写入一条聊天（新增或补丁合并），返回写入后的公开记录。 */
    async set(chatKey, patch) {
      const normalized = key(chatKey);
      validatePolicyPatch(patch);
      return store.set(normalized, patch);
    },

    /** 全部已配置聊天。 */
    list() {
      return store.list();
    },

    /** 删除一条聊天；`removed:false` 表示本来就没有。 */
    async remove(chatKey) {
      return store.remove(key(chatKey));
    },

    /** 只读诊断：后端、条数、损坏行、契约版本与闸门探测。永不抛错。 */
    status() {
      let status = {};
      try {
        status = store.status() ?? {};
      } catch {
        status = { version: 1, backend: 'memory', available: false, chats: 0, damaged: [] };
      }
      let contractVersion = version;
      return {
        ...status,
        contractVersion,
        admission: true,
        admissionContractVersion: ECPAN_ADMISSION_CONTRACT_VERSION,
        connectorGate: gateState(),
      };
    },

    /** 当前机器人及仅有离线配置的历史机器人，供人/群面板选择作用账号。 */
    directoryBots() {
      return directory.listBots(store.list());
    },

    /** 按人名/手机号或群名搜索；chatKey 只在 Host DTO 中供内部写回。 */
    async searchDirectory(botId, keyword, scope) {
      return directory.search(botId, keyword, scope);
    },

    /** 把已保存的裸 id 解析成可读 chip 名称。 */
    async resolveDirectory(botId, scope, ids) {
      return directory.resolve(botId, scope, ids);
    },
  };
}

export { policyError };
