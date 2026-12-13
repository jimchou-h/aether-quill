type CloseEmitter = {
  on: (event: 'close', listener: () => void) => unknown;
  off: (event: 'close', listener: () => void) => unknown;
};

type CloseRequest = CloseEmitter & { readonly complete?: boolean };

type CloseResponse = CloseEmitter & {
  readonly writableEnded: boolean;
  readonly destroyed?: boolean;
  readonly closed?: boolean;
};

/**
 * 客户端提前断开时取消上游生成；正常 res.end() 之后触发的 close 不算断开。
 * destroyed 在提前断开与正常结束路径上都可能为 true，只以 writableEnded 判定。
 * 注册监听前连接可能已经断开（例如上下文准备期间），因此注册后立即检查一次。
 */
export function bindClientDisconnectAbort(
  req: CloseRequest,
  res: CloseResponse,
  controller: AbortController
): { abortIfPrematureClose: () => void; dispose: () => void } {
  const abortIfPrematureClose = () => {
    if (res.writableEnded || controller.signal.aborted) {
      return;
    }
    controller.abort();
  };

  const abortIncompleteRequest = () => {
    // IncomingMessage also emits close after successfully reading the full body.
    if (!req.complete) abortIfPrematureClose();
  };
  req.on('close', abortIncompleteRequest);
  res.on('close', abortIfPrematureClose);

  if (res.destroyed || res.closed) {
    abortIfPrematureClose();
  }

  return {
    abortIfPrematureClose,
    dispose: () => {
      req.off('close', abortIncompleteRequest);
      res.off('close', abortIfPrematureClose);
    },
  };
}
