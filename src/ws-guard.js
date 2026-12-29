'use strict';
const { transport: policy } = require('./agent-policy.json');
function channel(socket, limits = policy) {
  const end = Date.now() + limits.connectionMs;
  let resetAt = Date.now() + 60000, incoming = 0, outgoing = 0;
  let closed = false;
  function close() {
    if (closed) return;
    closed = true;
    socket.terminate();
  }
  const timer = setTimeout(close, limits.connectionMs);
  timer.unref();
  socket.once('close', () => { clearTimeout(timer); closed = true; });

  function allow(out, data) {
    const now = Date.now();
    if (now >= resetAt) {
      resetAt = now + 60000;
      incoming = outgoing = 0;
    }
    const count = out ? ++outgoing : ++incoming;
    if (closed || now >= end || count > limits.messagesPerMinute ||
        Buffer.byteLength(data) > limits.maxWsBytes || (out && socket.bufferedAmount > 2 * limits.maxWsBytes)) {
      close();
      return false;
    }
    return true;
  }
  return {
    receive: data => allow(false, data),
    send(message, callback) {
      const text = JSON.stringify(message);
      if (!allow(true, text)) throw new Error('WS policy limit');
      socket.send(text, callback);
    },
    close,
  };
}
module.exports = { channel };
