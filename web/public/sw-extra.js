/*
 * 彩绘飞翔 v2.0.1 —— Service Worker 附加逻辑
 * 由 vite-plugin-pwa 的 `workbox.importScripts` 引入生成的 sw.js 顶部。
 *
 * 背景：PWA 升级后，已经打开（受旧 SW 控制）的页面不会自动换新，家长会看到「更新了但界面还是旧的」。
 * 做法：只有「本次是新版本接管（安装时已有 active SW）」时，才在 activate 阶段先 claim 再对
 *       受控窗口发起 WindowClient.navigate()，让页面立即用新 SW 的预缓存重新加载。
 *       首次安装（安装时没有 active SW）不刷新，避免白屏/多余跳转。
 * 注意：navigate() 不能 await 在 activate.waitUntil 里等（浏览器会把导航排到 activate 之后，
 *       实测会拖到 30s 以上）；这里发请求后只等一小段时间让导航发起，随后正常结束 activate。
 */
;(function () {
  /** 安装时是否已存在 active SW：true = 这是一次升级，而不是首次安装。 */
  var isUpgrade = Boolean(self.registration && self.registration.active)
  /** 发起导航后等待的宽限时间（ms）：让浏览器把导航排进队列，但不阻塞 activate 完成。 */
  var NAV_SETTLE_MS = 800

  function sleep(ms) {
    return new Promise(function (resolve) {
      setTimeout(resolve, ms)
    })
  }

  async function reloadControlledClients() {
    // 先 claim：navigate 只能作用于「已被本 SW 控制」的窗口；
    // workbox 的 clientsClaim 也在 activate 里，这里显式再 claim 一次确保时序。
    try {
      await self.clients.claim()
    } catch (error) {
      /* 忽略 */
    }
    if (!isUpgrade) {
      return
    }
    var clientList = []
    try {
      clientList = await self.clients.matchAll({ type: 'window', includeUncontrolled: false })
    } catch (error) {
      return
    }
    if (!clientList.length) {
      return
    }
    for (var index = 0; index < clientList.length; index += 1) {
      var client = clientList[index]
      try {
        var navigation = client.navigate(client.url)
        if (navigation && typeof navigation.catch === 'function') {
          // 不 await：否则 activate 会等待整页导航完成
          navigation.catch(function () {
            /* 导航被拒（个别浏览器）：退化为消息通知 */
            try {
              client.postMessage({ type: 'sketchflight:reload' })
            } catch (ignored) {
              /* 静默 */
            }
          })
        }
      } catch (error) {
        try {
          client.postMessage({ type: 'sketchflight:reload' })
        } catch (ignored) {
          /* 静默 */
        }
      }
    }
    await sleep(NAV_SETTLE_MS)
  }

  self.addEventListener('activate', function (event) {
    event.waitUntil(reloadControlledClients())
  })
})()
