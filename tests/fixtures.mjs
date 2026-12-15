// 测试工具：构造符合 DSH 真实结构的假事件
// 结构依据：P0 实测（见文档 §6.1）
//   user/message      → data.content
//   assistant/message → data.message.content  ★多嵌一层
//   turn/end          → data.{turn, reason}

let seqCounter = 0
export function resetSeq() { seqCounter = 0 }

export function makeSession(id = 'sess-test') {
  return { id, seq: seqCounter }
}

export function evTurnStart(turn, seq) {
  return { type: 'turn/start', seq: seq ?? ++seqCounter, time: Date.now(), data: { turn } }
}

export function evTurnEnd(turn, seq, reason = 'completed') {
  return { type: 'turn/end', seq: seq ?? ++seqCounter, time: Date.now(), data: { turn, reason: { kind: reason } } }
}

/** 用户消息：正文在 data.content */
export function evUser(text, { seq, turn, sourceKind = 'user' } = {}) {
  return {
    type: 'user/message',
    seq: seq ?? ++seqCounter,
    time: Date.now(),
    data: {
      content: [{ type: 'text', text }],
      source: { kind: sourceKind },
      role: 'user',
      id: 'u-' + (seq ?? seqCounter),
    },
  }
}

/** 助手消息：正文在 data.message.content（★多嵌套一层） */
export function evAssistant(text, { seq, turn, interrupted = false, withText = true } = {}) {
  const content = withText && text ? [{ type: 'text', text }] : [{ type: 'tool-call', name: 'x' }]
  const message = { role: 'assistant', content, source: { kind: 'model' }, id: 'a-' + (seq ?? seqCounter) }
  if (interrupted) message.interrupted = true
  return {
    type: 'assistant/message',
    seq: seq ?? ++seqCounter,
    time: Date.now(),
    data: { turn: turn ?? 1, step: 1, message, usage: {} },
  }
}

export function evSystem(text, { seq } = {}) {
  return {
    type: 'system/message',
    seq: seq ?? ++seqCounter,
    time: Date.now(),
    data: { content: [{ type: 'text', text }] },
  }
}

export function evToolResult({ seq } = {}) {
  return {
    type: 'tool/result',
    seq: seq ?? ++seqCounter,
    time: Date.now(),
    data: { content: [{ type: 'text', text: 'tool out' }] },
  }
}

export function evDeveloper(text, { seq } = {}) {
  return {
    type: 'developer/message',
    seq: seq ?? ++seqCounter,
    time: Date.now(),
    data: { content: [{ type: 'text', text }] },
  }
}

/** 压缩摘要：带 shadowedSeqs */
export function evCompaction(shadowedSeqs, { seq } = {}) {
  return {
    type: 'compaction/summary',
    seq: seq ?? ++seqCounter,
    time: Date.now(),
    data: { shadowedSeqs },
  }
}

/** surface replace 操作 */
export function evUserReplace(text, { seq, startSeq, endSeq } = {}) {
  return {
    type: 'user/message',
    seq: seq ?? ++seqCounter,
    time: Date.now(),
    data: {
      content: [{ type: 'text', text }],
      source: { kind: 'user' },
      surfaceOp: { op: 'replace', startSeq, endSeq },
    },
  }
}
