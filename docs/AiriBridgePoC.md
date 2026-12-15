# AIRI → ArkPets 状态桥接 PoC

> 本文记录 v1 PoC 的实现与验证。v2 的 AIRI 接入方向见 [独立 AIRI 适配](../integrations/airi/README.md)。

核查日期：2026-10-27。结论：AIRI 确实提供 `speechOutputGetPlaybackState` 和 `speechOutputPlaybackStateChangedEvent`，但它们是 renderer 内部语音总线 API。当前最小可行路径是修改 AIRI 源码，在音频宿主 Stage 中读取现有状态并调用桥接器的 `sendState`。本次完成源码核查、接入说明及独立 HTTP 传输客户端，**没有安装 AIRI 依赖、编译或运行真实 AIRI，也没有通过 M3 语音联调**。

## 固定源码与证据

调查固定在 moeru-ai/airi 提交 [`1884f56565e79a85a07a869033d339964e8e2009`](https://github.com/moeru-ai/airi/commit/1884f56565e79a85a07a869033d339964e8e2009)（提交时间 2026-10-27 05:35:36 UTC）。以下路径均属于该提交，不随 main 后续变化。

| 位置 | 已核对内容 |
| --- | --- |
| [`packages/stage-ui/src/services/speech/bus.ts`](https://github.com/moeru-ai/airi/blob/1884f56565e79a85a07a869033d339964e8e2009/packages/stage-ui/src/services/speech/bus.ts#L11) | `SpeechOutputPlaybackState`、两个事件定义、`getSpeechBusContext()` 和 BroadcastChannel 名称 |
| [`packages/stage-ui/src/components/scenes/Stage.vue`](https://github.com/moeru-ai/airi/blob/1884f56565e79a85a07a869033d339964e8e2009/packages/stage-ui/src/components/scenes/Stage.vue#L147) | 147–159 行：状态引用、查询处理器、变化广播；279 行：`chatSending`；434–462 行：播放开始/结束及活动轮次清空 |
| [`apps/stage-tamagotchi/src/renderer/composables/use-speech-output-voicing.ts`](https://github.com/moeru-ai/airi/blob/1884f56565e79a85a07a869033d339964e8e2009/apps/stage-tamagotchi/src/renderer/composables/use-speech-output-voicing.ts) | 上游现有跨窗口消费者：先订阅，再取快照；1 秒查询超时；事件优先于迟到快照；scope 销毁时取消订阅 |
| [`apps/stage-tamagotchi/src/main/services/airi/plugins/kits/index.ts`](https://github.com/moeru-ai/airi/blob/1884f56565e79a85a07a869033d339964e8e2009/apps/stage-tamagotchi/src/main/services/airi/plugins/kits/index.ts) | `createBuiltInExtensionKitRuntime()` 的 hostSources 为 widget、gamelet、tool 相关 Kit，没有 speech playback Kit |
| [`packages/plugin-sdk/src/extension/shared.ts`](https://github.com/moeru-ai/airi/blob/1884f56565e79a85a07a869033d339964e8e2009/packages/plugin-sdk/src/extension/shared.ts) | `ExtensionSetupContext` 提供 extension、subscriptions、kits、modules，没有 renderer 语音总线入口 |
| [`apps/stage-tamagotchi/src/renderer/widgets/extension-ui/components/extension-ui-host.vue`](https://github.com/moeru-ai/airi/blob/1884f56565e79a85a07a869033d339964e8e2009/apps/stage-tamagotchi/src/renderer/widgets/extension-ui/components/extension-ui-host.vue) | extension iframe 使用自己的 MessagePort 上下文及 widget publish 流程，没有转发上述播放状态事件 |
| [`package.json`](https://github.com/moeru-ai/airi/blob/1884f56565e79a85a07a869033d339964e8e2009/package.json) / [`apps/stage-tamagotchi/package.json`](https://github.com/moeru-ai/airi/blob/1884f56565e79a85a07a869033d339964e8e2009/apps/stage-tamagotchi/package.json) | 根版本 0.12.0、`pnpm@11.24.0`、`dev:tamagotchi`、desktop 的 `typecheck` 与 `build` 脚本 |

本次 git HTTPS clone 连接失败；随后通过 GitHub HTTP API 取得 commit、完整文件树，并通过固定 commit 的 raw URL 阅读上述源码。开发搜索索引未返回有关这两个符号的有效源码证据，结论以固定提交源码为准。

## API 与状态语义

实际定义是：

```ts
interface SpeechOutputPlaybackState {
  speaking: boolean
  voicing: boolean
}
```

- `speechOutputGetPlaybackState` 是 `defineInvokeEventa<SpeechOutputPlaybackState>('eventa:audio:speech:output:get-playback-state')`；无业务请求体，调用参数为 `undefined`。
- `speechOutputPlaybackStateChangedEvent` 是 `defineEventa<SpeechOutputPlaybackState>('eventa:audio:speech:output:playback-state-changed')`；订阅回调从 `event.body` 读取状态。
- `getSpeechBusContext()` 使用 Eventa 的 BroadcastChannel adapter，频道为 `proj-airi:pipelines:outputs:speech`。它不是 HTTP、MCP 或 AIRI server WebSocket 的公开事件。
- `speaking` 对应正在播放的音频段，句间暂停会变为 false。
- 上游注释明确说明 `voicing`："It stays true in the pauses between sentences, and turns false when no response is open." 实现中 `onPlaybackStart` 将其设为 true；`voice.activeTurns` 清空时设为 false。静音或未生成音频不会凭空进入 voicing。播放结束、取消和打断的效果依赖活动轮次退出，不能用 LLM 文本结束代替语音结束。
- `thinking` 不是这两个 API 的字段。PoC 使用 Stage 已有的 `chatSending`（`storeToRefs(useChatStore()).sending`）作为近似值，上游也用它选择 thinking presence。这表示聊天正在发送/生成，不能宣称是模型内部思考状态，也不保证覆盖所有后台 agent 工作。

映射顺序：`speechVoicing ? 'voicing' : chatSending ? 'thinking' : 'silent'`。voicing 优先，以免文本生成与播放重叠时打断说话动画。

## 可安装 extension 能否直接订阅

**当前提交没有找到可安装 extension 通过受支持的 Kit API 订阅该播放状态的实现。** 定义 extension、声明权限或导入同名事件并不会自动连接 renderer 的 BroadcastChannel。

宿主内置 Kit、SDK setup 类型和 extension iframe 转发链均未提供 speech state 订阅入口。因此不能提供一个只导入 `getSpeechBusContext()` 就声称有效的 Node extension 示例。Node 的 BroadcastChannel 与 Chromium renderer 的频道不是同一传输；iframe 是否同源还取决于加载方式，不能据频道名称推定它可访问宿主。

本结论不意味着所有定制 iframe 技巧都绝对不可行，而是没有受支持、经核实的无源码修改安装路径。产品化时可新增宿主 Kit，将快照和变化事件转发给 extension，并定义权限、取消订阅和断线语义；这超出当前最小 PoC。

## 推荐：音频宿主中的最小源码接入

1. 在 AIRI 的独立 checkout 检出上述 commit，按该版本仓库说明准备环境，使用 packageManager 指定的 pnpm。不要把适配器安装到 ArkPets Java 进程。
2. 修改 AIRI 的 `packages/stage-ui/src/components/scenes/Stage.vue`。在 `chatSending` 声明之后接入下面函数；`speechVoicing` 和 `chatSending` 都是该文件已经存在的引用。只在实际音频宿主启用一次，模型预览/其他 Stage 实例不要同时成为状态生产者。
3. 将本仓库 `integrations/airi/airi-state-client.mjs`、`airi-state-client.d.mts`、`airi-state-client.ts` 复制到 AIRI 的 `packages/stage-ui/src/services/arkpets/`，按下节创建 `sendState`，再调用 `installArkPetsStateBridge(sendState)`。HTTP 客户端已实现；将它接到 AIRI 运行时配置和音频宿主仍需在 AIRI checkout 中完成。
4. 使用 AIRI 现有命令检查及启动：`pnpm --filter @proj-airi/stage-tamagotchi typecheck`，`pnpm --filter @proj-airi/stage-tamagotchi build`，`pnpm dev:tamagotchi`。这些命令来自固定提交脚本，本次没有执行。

以下示例放在 Stage 的 `<script setup lang="ts">` 中，复用已经导入的 `watch`、`onUnmounted`。代码是待编译验证的源码接入示例。

```ts
type ArkPetsState = 'thinking' | 'voicing' | 'silent'

function installArkPetsStateBridge(
  sendState: (message: { state: ArkPetsState }) => Promise<void>,
) {
  let disposed = false
  let busy = false
  let dirty = false

  const currentState = (): ArkPetsState => speechVoicing.value
    ? 'voicing'
    : chatSending.value ? 'thinking' : 'silent'

  async function publish() {
    if (disposed)
      return
    if (busy) {
      dirty = true
      return
    }
    busy = true
    try {
      do {
        dirty = false
        await sendState({ state: currentState() })
      } while (dirty && !disposed)
    }
    catch (error) {
      console.warn('[arkpets] State delivery failed', error)
    }
    finally {
      busy = false
    }
  }

  const stop = watch([speechVoicing, chatSending], () => {
    void publish()
  }, { immediate: true })
  const heartbeat = setInterval(() => { void publish() }, 1000)

  onUnmounted(() => {
    disposed = true
    clearInterval(heartbeat)
    stop()
  })
}
```

传输回调必须在有限时间内 resolve/reject，检查非成功 HTTP 状态并拒绝 Promise；错误对象不得含 token。已提供的客户端默认超时为 1 秒，覆盖响应头和响应体读取。示例只允许一个请求在途，将途中变化合并为最新状态，发送失败后由下一次心跳重试，不积累旧状态队列。卸载后停止新增发送；在途请求仍可能完成，所以桥接器应从最后一次接受的状态开始计算失联期限。不能依赖窗口退出时最后一个 silent 请求一定送达。

v1 的心跳契约如下。每秒提供最新状态，桥接器管理 5 秒租约。重复 voicing 是存活证明，桥接器应去重动作而保留续租效果。状态来源停止后不得继续无限续租。显式 MCP 动作优先于状态输入，优先期结束后应用最新状态。适配器只发送状态，不猜测模型动作 ID。

如果从 renderer 直接调用 loopback HTTP，必须实际验证 CORS、CSP、origin 与鉴权配置；源码示例本身不保证跨源请求获准。另一条路径是通过受限 preload/IPC 交给 Electron 主进程发送。token 应由本机运行时配置提供，不能写进源码或公开的前端构建环境变量。当前交付包含状态生产示例与独立 HTTP 客户端，不包含 AIRI 宿主接线或 preload/IPC 实现。

## HTTP 传输工厂

已对齐 当时的桥接器和现位于 `integrations/airi/legacy/adapter.ts` 的适配器：状态服务需显式设置 `ARKPETS_BRIDGE_ENABLE=1`，默认端口 8767，复用 `ARKPETS_CONTROL_TOKEN`。客户端向 **桥接器的** `POST /state` 发送 `{"state":"voicing"}`，不是向 Java 的 8766 端口发送状态。确认响应为 `{"accepted":true,"state":"voicing"}` 才 resolve。

复制文件后，Stage 中可这样创建传输（`runtimeConfig` 表示调用方提供的本机运行时配置，不是 AIRI 已有 API）：

```ts
import { createAiriStateClient } from '../../services/arkpets/airi-state-client'

// Supply these values from your desktop runtime configuration.
const sendState = createAiriStateClient({
  url: runtimeConfig.arkPetsStateUrl, // e.g. http://127.0.0.1:8767/state
  token: runtimeConfig.arkPetsToken,
  timeoutMs: 1000,
})
installArkPetsStateBridge(sendState)
```

工厂只接受 HTTP、字面地址 `127.0.0.1` 和 `/state` 路径；不接受 hostname、IPv6、URL 用户凭据、查询串和 fragment。该限制匹配桥接器实际 IPv4 listener。拒绝重定向，避免凭据被转发；非 2xx、无效 JSON、未接受或状态不匹配的确认、网络失败和超时均拒绝 Promise。错误不附带原始 fetch cause、URL、响应正文或 token。客户端没有自动重试或定时器心跳，心跳由上一节的宿主适配器负责；HTTP 成功仅证明状态被接受，不代表桌宠动作已应用。

Node.js 22+ 可以直接导入 `.mjs`，无需安装依赖或 TypeScript 构建。`.ts` 是 AIRI 的类型入口，`.d.mts` 描述同一实现的类型。运行独立传输测试：

```powershell
node --test integrations/airi/airi-state-client.test.mjs
```

测试使用真实 loopback HTTP fixture，检查三种状态、重复心跳、请求路径和 Bearer、配置拒绝、非 2xx、错误确认、禁止重定向、响应头/体超时及连接中断。该测试不是 AIRI 宿主接入测试，也不是 Java/桌宠端到端验证。

本次实测环境 Node.js v24.18.0：上述测试 7/7 通过；使用已有 `bridge/node_modules/.bin/tsc.cmd --noEmit --strict --module nodenext --moduleResolution nodenext --target es2022 integrations/airi/airi-state-client.ts` 检查类型入口通过；`git diff --check` 通过。未修改 bridge 源码或依赖。

## 备选：另一个 AIRI renderer 中订阅

上游已有 `useSpeechOutputVoicing()` 可以在 Vue scope 内直接调用。若需要自己写订阅，真实 API 调用形态如下（应放在与音频宿主不同、能够加入同一频道的 renderer 中）：

```ts
import { defineInvoke } from '@moeru/eventa'
import {
  getSpeechBusContext,
  speechOutputGetPlaybackState,
  speechOutputPlaybackStateChangedEvent,
} from '@proj-airi/stage-ui/services/speech/bus'

const context = getSpeechBusContext()
let eventArrived = false
const stop = context.on(speechOutputPlaybackStateChangedEvent, (event) => {
  if (!event?.body)
    return
  eventArrived = true
  // Feed event.body.voicing to the adapter's current state.
})
const getPlaybackState = defineInvoke(context, speechOutputGetPlaybackState)
getPlaybackState(undefined, { signal: AbortSignal.timeout(1000) })
  .then((state) => {
    if (!eventArrived) {
      // Feed state.voicing to the adapter's initial state.
    }
  })
  .catch(error => console.warn('[arkpets] Speech host unavailable', error))
// Call stop() when the owning scope is disposed.
```

这段只展示快照/事件 API，不是完整存活检测器。上游 composable 首次查询失败后以 false 作为显示默认值，但桥接器不能把这种默认值当作已确认的 silent。另一个窗口也可能在音频宿主崩溃后继续存活：应定期用查询确认宿主仍响应，超时后停止状态心跳，让 ArkPets 租约过期；同时防止较旧查询结果覆盖期间的新事件。仅缓存一次 voicing 并永久每秒重发会使桌宠卡在说话状态。推荐的宿主内接入避免了这种额外窗口存活差异。

## 真实联调验收（尚未执行）

| 场景 | 期望观察 |
| --- | --- |
| 开始生成，尚无音频 | thinking；不提前进入 voicing |
| 首段音频实际开始 | voicing，动作只启动一次 |
| 多句语音间隙及超过 5 秒的长语音 | voicing 持续，心跳续租，重复事件不重播 |
| 文本流已结束但音频仍播放 | 保持 voicing |
| 自然播放结束、手动停止、打断、静音 | 活动轮次退出后 voicing 清除；再按 chatSending 选择 thinking 或 silent |
| TTS 无音频或失败 | 不虚构 voicing；生成结束回 silent |
| 退出 AIRI、关闭音频宿主、断开传输 | 停止心跳；有限租约到期后恢复 ArkPets 自动行为 |
| voicing 期间使用显式 MCP 动作 | 显式动作优先；到期后使用最新状态 |
| 重启 AIRI 或重新挂载 Stage | 初始状态同步；无重复生产者和残留定时器 |

验收时分别记录 AIRI commit、OS、语音提供方、发送状态时间、桥接器接受结果以及 ArkPets 实际动作查询。模拟状态测试通过只属于 M2；只有上述真实发声/打断/退出链路实际运行并留下结果，才能标记 M3 通过。
