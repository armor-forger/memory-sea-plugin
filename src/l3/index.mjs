// L3 层：实体库 + 时间-事件-实体库 + 归一化旁路库
// 设计依据：§5.1-§5.4、§13（写入语义）、§6.5（归一化六不变式）

import { hash32 } from '../hash.mjs'

const ENTITY_TYPES = new Set(['person', 'org', 'project', 'item', 'concept', 'place', 'event', 'other'])

/** 规范化名称：NFKC + trim + 折叠空白。 */
function normName(s) {
  return String(s ?? '').normalize('NFKC').trim().replace(/\s+/g, ' ')
}

/** entity_id 派生：ent_ + 32hex（严格满足 schema CHECK） */
export function deriveEntityId(namespace, entityType, canonical, distinctKey = '') {
  const src = `${normName(namespace)}|${entityType}|${normName(canonical)}|${normName(distinctKey)}`
  return 'ent_' + hash32(src)
}

export function createL3({ store, config, embedder = null }) {
  const stats = {
    entitiesCreated: 0,
    entitiesReused: 0,
    eventsCommitted: 0,
    eventsDuplicate: 0,
    eventsSuperseded: 0,
    mappingsCreated: 0,
    lastError: null,
  }

  const ns = config._namespace
  const owner = config._ownerPersonaId

  /**
   * 确保 persona 记录存在（★服务版有 FK: event.owner_persona_id → persona）。
   * 幂等；插件启动时调用一次。
   */
  function ensurePersona(db, personaId, namespace = ns, name = null) {
    if (!personaId) return
    const hit = db.prepare('SELECT persona_id FROM persona WHERE persona_id=?').get(personaId)
    if (hit) return
    const now = Date.now()
    db.prepare(`INSERT INTO persona(persona_id,name,namespace,bio,settings_json,is_active,created_at,updated_at)
                VALUES(?,?,?, '', '{}', 1, ?, ?)`)
      .run(personaId, name || personaId, namespace, now, now)
  }

  /** get-or-create 实体。返回 entity_id。 */
  function ensureEntity(db, { canonical, entity_type, distinct_key = '', namespace = ns, role_hint }) {
    const name = normName(canonical)
    if (!name) throw new Error('entity.canonical must be non-empty')
    const nameNorm = normName(name).toLowerCase()
    // ★不再强制归一：模型会传 group/vehicle 等，丢掉会损失语义。
    //   只清洗（小写、去空白、限长），空值才兜底。
    const rawType = String(entity_type || '').trim().toLowerCase().slice(0, 20)
    const type = rawType || 'other'
    let dk = normName(distinct_key)
    // ★实测修复：模型会把已注册实体的 entity_id 误填进 distinct_key
    //   （参数描述 "disambiguate same-name entities" 被理解成"填实体标识"），
    //   导致同一个人因 anchor_hash 变化被建两次。这里直接丢弃这种值。
    if (/^ent_[0-9a-f]{32}$/i.test(dk)) dk = ''
    // ★对齐服务版：entity_id 由 (namespace, canonical_norm, anchor_hash) 派生
    //   插件用 distinct_key 参与 anchor_hash，实现"同名不同物"
    const anchorHash = hash32(`${namespace}\0${nameNorm}\0${dk}`)
    const eid = 'ent_' + hash32(`${namespace}\0${anchorHash}`)

    // 1) 精确命中（含 distinct_key）
    const hit = db.prepare('SELECT entity_id FROM entity WHERE entity_id=?').get(eid)
    if (hit) {
      stats.entitiesReused++
      return eid
    }

    // 2) ★只在 distinct_key 为空时兜底：库里同名同类型只有 1 个就直接复用。
    //   保留 distinct_key 非空时的"同名不同人"语义（张伟/甲方 vs 张伟/乙方 仍是两个）。
    if (!dk) {
      let same = []
      try {
        same = db.prepare(`
          SELECT entity_id FROM entity
          WHERE namespace=? AND canonical_norm=? AND entity_type=? AND status='active'
        `).all(namespace, nameNorm, type)
      } catch { /* 吞 */ }
      if (same.length === 1) {
        stats.entitiesReused++
        return same[0].entity_id
      }
    }

    // 3) 新建
    // ★对齐服务版：anchor_src/anchor_hash 均 NOT NULL
    db.prepare(`INSERT INTO entity(entity_id,canonical,canonical_norm,entity_type,namespace,
                  anchor_src,anchor_hash,status,is_persona_entity,created_at)
                VALUES(?,?,?,?,?, 'first_seen', ?, 'active', 0, ?)`)
      .run(eid, name, nameNorm, type, namespace, anchorHash, Date.now())
    stats.entitiesCreated++
    return eid
  }

  /** 写实体别名（名称层：alias → entity_id）。对齐服务版列结构。 */
  function upsertAliases(db, entityId, aliases, namespace = ns) {
    if (!Array.isArray(aliases) || !aliases.length) return
    // ★P0-6：按 (entity_id, normalized_alias) 去重，不再按 (namespace, normalized_alias) 改绑。
    //   服务版语义：同一实体可有多别名；不同实体即使别名相同也各自保留，
    //   否则同名不同物（同城两家同名公司）会互相劫持别名。
    const sel = db.prepare(`SELECT alias_id FROM entity_alias
      WHERE entity_id=? AND namespace=? AND normalized_alias=? AND status='active'`)
    const ins = db.prepare(`INSERT INTO entity_alias(alias_id,alias,normalized_alias,entity_id,namespace,status,confidence)
                            VALUES(?,?,?,?,?, 'active', 1.0)`)
    for (const a of aliases) {
      const raw = normName(a)
      if (!raw) continue
      const norm = raw.toLowerCase()
      if (sel.get(entityId, namespace, norm)) continue
      // 确定性 alias_id，重复调用幂等
      ins.run('als_' + hash32(`${namespace}|${entityId}|${norm}`), raw, norm, entityId, namespace)
    }
  }

  /** 写实体属性。服务版无 entity_attr 表，故跳过（属性走 entity_alias + event）。 */
  function upsertAttrs(db, entityId, attrs, namespace = ns) {
    // 服务版没有 entity_attr 表；属性应通过 commit_event 的 event 表达。
    // 保留函数签名以兼容调用方，实际不写库。
    if (!Array.isArray(attrs) || !attrs.length) return
  }

  /**
   * 计算 request_hash（§5.3 规范化：剔 event_ts，含 distinct_key 与实体身份）。
   * ★精简后：只用 essence 表达事件语义（condition/process/decision/thread 不再单列），
   *   hash 只覆盖「哪些实体 + 什么类型 + 哪个 slot + 说了什么」，重复提交仍能正确判重。
   */
  function computeRequestHash({ namespace, owner_persona_id, event_type, slot_key, entities, essence }) {
    const ents = (entities || [])
      .map((e) => ({
        c: normName(e.canonical),
        t: e.entity_type || 'concept',
        r: e.role || 'mention',
        d: normName(e.distinct_key || ''),
      }))
      .sort((a, b) => (a.c + a.t + a.d).localeCompare(b.c + b.t + b.d))
    const payload = {
      ns: namespace,
      o: owner_persona_id,
      et: event_type || 'history',
      sk: slot_key || '',
      e: ents,
      es: essence || '',
    }
    // 稳定序列化（键顺序固定）
    return hash32(JSON.stringify(payload))
  }

  /**
   * 提交一条事件（§13）。
   * @returns {{event_id, duplicate, record_state, event_kind, entities}}
   */
  async function commitEvent(input) {
    const t0 = Date.now()
    try {
      await store.warmup
      if (!store.db) throw new Error('store not ready')

      const namespace = input.namespace || ns
      const ownerId = input.owner_persona_id || owner
      const entitiesIn = Array.isArray(input.entities) ? input.entities : []
      if (!entitiesIn.length) throw new Error('entities must be a non-empty array')

      // 恰好一个 subject（不传则第一个）
      const subjects = entitiesIn.filter((e) => e.role === 'subject')
      if (subjects.length > 1) throw new Error('exactly one entity may have role=subject')
      const ranked = entitiesIn.map((e, i) => ({ ...e, role: e.role || (i === 0 ? 'subject' : 'mention') }))
      const primaryName = (ranked.find((e) => e.role === 'subject') || ranked[0]).canonical

      // ★修复卡点 1：event_ts 缺省用服务端时间，并拒绝/钳制未来时间
      //   100 轮测试发现模型会编造 "2027-06" 这类未来时间戳，导致取代顺序错乱。
      const nowMs = Date.now()
      let eventTs = Number(input.event_ts)
      if (!Number.isFinite(eventTs) || eventTs <= 0) {
        eventTs = nowMs                       // 缺省：用服务端当前时间
      }
      // 未来时间超过 1 分钟 → 钳制到当前（模型不可能知道"未来发生的事"）
      if (eventTs > nowMs + 60_000) {
        eventTs = nowMs
      }
      const now = nowMs
      const drift = Math.abs(now - eventTs)
      if (drift > 10 * 365 * 24 * 3600 * 1000) throw new Error('event_ts is implausible (±10y)')

      const eventType = input.event_type === 'state' ? 'state' : 'history'
      const accessScope = ['private', 'shared', 'public'].includes(input.access_scope) ? input.access_scope : 'shared'

      // ★折叠成员预校验（§服务版 commit_event L783-813 对齐）
      const foldIds = Array.isArray(input.fold_event_ids)
        ? [...new Set(input.fold_event_ids.filter((x) => typeof x === 'string' && x))]
        : []
      const SCOPE_RANK = { private: 0, shared: 1, public: 2 }

      // ---- 预检折叠成员（在事务外做只读校验，事务内再校验一次防并发）----
      let foldMembers = []
      if (foldIds.length) {
        await store.warmup
        const db0 = store.db
        const ph = foldIds.map(() => '?').join(',')
        const found = db0.prepare(`SELECT event_id, event_ts, ts_start, ts_end, primary_entity_id,
                                      timeline_state, access_scope, owner_persona_id, namespace, event_kind
                                    FROM event WHERE event_id IN (${ph})`).all(...foldIds)
        const byId = new Map(found.map((r) => [r.event_id, r]))
        if (byId.size !== foldIds.length) {
          throw new Error('some fold members are missing')
        }
        foldMembers = foldIds.map((id) => byId.get(id))
        for (const m of foldMembers) {
          if (m.owner_persona_id !== ownerId || m.namespace !== namespace) {
            throw new Error(`fold member ${m.event_id} belongs to another owner/namespace`)
          }
          if (m.timeline_state !== 'active') {
            throw new Error(`event is already folded: ${m.event_id}`)
          }
          if (SCOPE_RANK[accessScope] > SCOPE_RANK[m.access_scope]) {
            throw new Error('milestone access_scope cannot be broader than its members')
          }
          // ★禁止嵌套折叠：成员本身不能是 milestone
          if (m.event_kind === 'milestone') {
            throw new Error(`nested fold not allowed: ${m.event_id} is already a milestone`)
          }
          // ★所有折叠成员必须同 primary_entity_id（对齐服务版 L796-797）
          //   milestone 的 primary_entity 由 entities[0] 决定，此处先记下待比
        }

        // 严格校验：所有成员的 primary_entity_id 必须一致。
        //
        // 这条曾经"太严"（1 条不同就整批报错），但根因不在约束、在**事件选择**：
        //   fold 查询曾用"A 和 B 共同出现"把所有相关事件都拉进来，
        //   于是「甲 × 示例组织」里混进了 primary=乙 的一条。
        //   现在 fold 只选 primary 与里程碑相同的事件（tools/index.mjs），
        //   成员 primary 天然一致，这条约束恢复为严格校验，用于兜住实现错误。
        const primIds = new Set(foldMembers.map((m) => m.primary_entity_id))
        if (primIds.size > 1) {
          throw new Error('fold members must share the same primary entity (got ' + primIds.size + ')')
        }
        foldMembers.__primaryEntityId = [...primIds][0]
      }

      // 实体身份进 hash（用规范化后的 canonical + distinct_key）
      const hashEnts = ranked.map((e) => ({
        canonical: primaryName && e.role === 'subject' ? e.canonical : e.canonical,
        entity_type: e.entity_type,
        role: e.role,
        distinct_key: e.distinct_key,
      }))
      const requestHash = computeRequestHash({
        namespace, owner_persona_id: ownerId,
        event_type: eventType, slot_key: input.slot_key,
        entities: hashEnts,
        essence: input.essence,
      })

      // 幂等检查
      const dup = store.db.prepare('SELECT event_id,record_state FROM event WHERE namespace=? AND request_hash=?')
        .get(namespace, requestHash)
      if (dup) {
        stats.eventsDuplicate++
        return { event_id: dup.event_id, duplicate: true, record_state: dup.record_state, event_kind: 'atomic', entities: [] }
      }

      // ── 语义去重（可选：配了 embedding 才走）──
      //
      // 背景：模型会对同一件事写两条（详细版 + 摘要版），文案差异大 → request_hash 不同。
      // 曾用字符 Jaccard，实测同事件 0.09~0.46 与不同事件 0.14 完全重叠，不可用。
      // 向量余弦实测可分：同事件 0.70~0.96，不同事件 0.45~0.67 → 阈值 0.70。
      //
      // 无 embedding 配置时静默跳过（保持零外部依赖），只保留精确 hash 判重。
      if (embedder?.enabled && input.essence) {
        try {
          const tsTol = 10 * 60 * 1000
          const nameNorms = hashEnts.map((e) => normName(e.canonical).toLowerCase()).filter(Boolean)
          if (nameNorms.length) {
            const ph = nameNorms.map(() => '?').join(',')
            const cands = store.db.prepare(`
              SELECT DISTINCT e.event_id, e.essence FROM event e
              JOIN event_entity ee ON ee.event_id = e.event_id
              JOIN entity en ON en.entity_id = ee.entity_id
              WHERE e.namespace=? AND e.record_state='current' AND e.timeline_state='active'
                AND ABS(e.event_ts - ?) <= ?
                AND en.canonical_norm IN (${ph})
              LIMIT 12
            `).all(namespace, eventTs, tsTol, ...nameNorms)
            if (cands.length) {
              const vecs = await embedder.embed([input.essence, ...cands.map((c) => c.essence)])
              if (vecs && vecs.length === cands.length + 1) {
                const target = vecs[0]
                for (let i = 0; i < cands.length; i++) {
                  const sim = embedder.cosine(target, vecs[i + 1])
                  if (sim >= embedder.threshold) {
                    stats.eventsDuplicate++
                    return {
                      event_id: cands[i].event_id,
                      duplicate: true,
                      record_state: 'current',
                      event_kind: 'atomic',
                      entities: [],
                      similarity: Number(sim.toFixed(4)),
                    }
                  }
                }
              }
            }
          }
        } catch { /* 语义去重失败不影响主流程 */ }
      }

      const result = { entities: [] }
      const r = await (async () => {
        try {
          store.db.exec('BEGIN IMMEDIATE')
          const db = store.db

          // 0) ★服务版 FK：owner_persona_id → persona，先保证存在
          ensurePersona(db, ownerId, namespace)

          // 1) 实体 get-or-create
          const resolved = ranked.map((e) => {
            // ★区分「新建」与「复用」：用 stats 差值判断，供工具层提示补录属性
            const createdBefore = stats.entitiesCreated
            const eid = ensureEntity(db, {
              canonical: e.canonical, entity_type: e.entity_type,
              distinct_key: e.distinct_key, namespace,
            })
            const isNew = stats.entitiesCreated > createdBefore
            result.entities.push({
              entity_id: eid,
              canonical: normName(e.canonical),
              entity_type: e.entity_type,
              distinct_key: e.distinct_key || '',
              created: isNew,
            })
            return { eid, role: e.role, spec: e }
          })
          const primaryId = (resolved.find((x) => x.role === 'subject') || resolved[0]).eid

          // ★折叠成员必须与 milestone 共享 primary entity（对齐服务版 L796-797）
          if (foldMembers.length && foldMembers.__primaryEntityId
              && foldMembers.__primaryEntityId !== primaryId) {
            throw new Error('all fold members must share the milestone primary entity')
          }

          // 2) 别名 + 属性
          // ★对齐服务版 L800-806：新建实体时把 canonical 本身也注册为别名
          for (const { eid, spec } of resolved) {
            const aliasList = Array.isArray(spec.aliases) ? [...spec.aliases] : []
            if (spec.canonical && !aliasList.includes(spec.canonical)) aliasList.push(spec.canonical)
            upsertAliases(db, eid, aliasList, namespace)
            upsertAttrs(db, eid, spec.attrs, namespace)
          }

          // 3) 取代语义（仅 state + slot_key）
          // ★修复卡点 2：强制唯一 current
          //   100 轮测试发现同一 slot 会出现两个 current（模型编造的未来时间戳导致排序歧义）。
          //   改法：事务内先查全部 priors，把「比新事件旧」的全部置 superseded，
          //         再复查是否还有 current，若有则按 (event_ts DESC, created_at DESC) 只保留最新一条。
          let recordState = 'current'
          let supersedesId = null
          let supersededCount = 0
          if (eventType === 'state' && input.slot_key) {
            const priors = db.prepare(`SELECT event_id,event_ts,created_at FROM event
              WHERE owner_persona_id=? AND namespace=? AND primary_entity_id=? AND slot_key=?
                AND event_type='state' AND record_state='current' AND timeline_state='active'
              ORDER BY event_ts DESC, created_at DESC`).all(ownerId, namespace, primaryId, input.slot_key)

            // 判定：新事件是否"更晚"（同刻也视为并列，但为避免双 current，同刻取先到者为准）
            const newestPrior = priors[0]
            const isLateArrival = newestPrior && newestPrior.event_ts > eventTs
            if (isLateArrival) {
              recordState = 'superseded'          // 晚到的旧事件，不篡位
            } else {
              const older = priors.filter((p) => p.event_ts <= eventTs)
              supersedesId = older.length ? older[0].event_id : null
            }

            if (recordState === 'current') {
              const up = db.prepare("UPDATE event SET record_state='superseded' WHERE event_id=?")
              // 所有 event_ts <= 新事件的 prior 都被取代（含同刻，保证唯一 current）
              for (const p of priors) {
                if (p.event_ts <= eventTs) { up.run(p.event_id); supersededCount++ }
              }
            }
          }

          // 4) 写事件（★列名对齐服务版：condition_text / process_text / event_kind）
          const eid = 'evt_' + hash32(`${namespace}|${ownerId}|${primaryId}|${requestHash}`)
          // ★服务版 schema 里 condition_text / decision 是 NOT NULL + 非空 CHECK，
          //   但单机的语义只有 event 本身（essence 一句话已涵盖"什么事/什么决定/什么条件"），
          //   所以这三个字段统一由 essence 填充，不再让模型分开传（实测模型从不填，纯冗余）。
          const essenceText = String(input.essence ?? '').trim()
          const safeEssence = essenceText || '(未说明)'
          const safeCondition = safeEssence
          const safeDecision = safeEssence
          const processText = String(input.process ?? '').trim()   // 过程可选，保留兼容

          // ★折叠：milestone 的时间窗必须覆盖成员，且 event_ts == ts_end
          let tsStart = input.ts_start ?? eventTs
          let tsEnd = input.ts_end ?? eventTs
          const isMilestone = foldMembers.length > 0
          if (isMilestone) {
            const expectedStart = Math.min(...foldMembers.map((m) => m.ts_start ?? m.event_ts))
            const expectedEnd = Math.max(...foldMembers.map((m) => m.ts_end ?? m.event_ts))
            tsStart = expectedStart
            tsEnd = expectedEnd
            if (eventTs !== expectedEnd) {
              // 自动修正：milestone 的 event_ts 应等于 ts_end
            }
          }
          const eventKind = isMilestone ? 'milestone' : 'atomic'

          db.prepare(`INSERT INTO event(event_id,request_hash,event_ts,ts_start,ts_end,
                        owner_persona_id,namespace,access_scope,primary_entity_id,
                        condition_text,process_text,decision,essence,event_type,slot_key,
                        event_kind,timeline_state,record_state,supersedes_event_id,confidence,created_at)
                      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
            .run(eid, requestHash, tsEnd,
                 tsStart, tsEnd,
                 ownerId, namespace, accessScope, primaryId,
                 safeCondition, processText, safeDecision, safeEssence,
                 eventType, input.slot_key ?? null,
                 eventKind, 'active', recordState, supersedesId, input.confidence ?? 1.0, Date.now())
          result.event_id = eid
          result.record_state = recordState
          result.event_kind = 'atomic'
          result.duplicate = false
          stats.eventsCommitted++
          stats.eventsSuperseded += supersededCount

          // 5) event_entity
          const iee = db.prepare('INSERT OR IGNORE INTO event_entity(event_id,entity_id,role,confidence) VALUES(?,?,?,?)')
          for (const { eid: entId, role, spec } of resolved) {
            iee.run(eid, entId, role, spec.confidence ?? 1.0)
          }


          // 6) source_refs（溯源）★对齐服务版：event_source_ref(event_id, layer, source_id, ref)
          //    source_id 对 L1 用 l1_id、对 L2 用 l2_id（服务版语义）
          if (Array.isArray(input.source_refs)) {
            const isr = db.prepare(`INSERT OR IGNORE INTO event_source_ref
              (event_id,layer,source_id,ref) VALUES(?,?,?,?)`)
            for (const s of input.source_refs) {
              const layer = s.layer === 'L1' ? 'L1' : 'L2'
              let sourceId = s.source_id
              if (!sourceId) {
                if (layer === 'L1' && s.session_id && typeof s.seq === 'number') {
                  sourceId = 'l1_' + hash32(`${s.session_id}|${s.seq}`)
                } else if (layer === 'L2') {
                  sourceId = s.l2_id
                }
              }
              if (!sourceId) continue
              isr.run(eid, layer, sourceId, s.ref ?? '')
            }
          }

          // 6.5) ★向量化（可选）：写入事件的同时把向量存进 event_embedding，
          //      供后续语义去重和语义召回复用，避免每次现算。
          if (embedder?.enabled) {
            try {
              const vecs = await embedder.embed([safeEssence])
              if (vecs && vecs.length === 1) {
                const v = vecs[0]
                db.prepare(`INSERT OR REPLACE INTO event_embedding
                  (event_id,model,dimension,vector,content_hash,embedded_at)
                  VALUES(?,?,?,?,?,?)`).run(
                  eid,
                  embedder.model || 'external-embed',
                  v.length,
                  embedder.vecToBlob(v),
                  hash32(safeEssence),
                  Date.now(),
                )
              }
            } catch { /* 向量化失败不影响主流程 */ }
          }

          // 7) ★折叠：写 event_fold + 把成员标成 folded（对齐服务版 L894-904）
          if (isMilestone) {
            const insFold = db.prepare(`INSERT INTO event_fold(milestone_event_id,member_event_id,ordinal,created_at)
                                        VALUES(?,?,?,?)`)
            const updMember = db.prepare(`UPDATE event SET timeline_state='folded', folded_into_event_id=?
                                          WHERE event_id=?`)
            foldMembers.forEach((m, ordinal) => {
              insFold.run(eid, m.event_id, ordinal, Date.now())
              updMember.run(eid, m.event_id)
            })
            result.folded_event_ids = foldMembers.map((m) => m.event_id)
          }

          // 8) ★对齐服务版：raw_message_entity（L1 消息 ↔ 实体锚定）
          //    用于 L1 回退检索时按实体过滤（服务版 service.py L320-325）
          //    注意：raw_message 有 FK，必须先确认消息已入库
          if (Array.isArray(input.source_refs)) {
            const l1Refs = input.source_refs
              .filter((s) => (s.layer === 'L1') && typeof s.seq === 'number' && s.session_id)
              .map((s) => 'l1_' + hash32(`${s.session_id}|${s.seq}`))
            if (l1Refs.length) {
              const irme = db.prepare('INSERT OR IGNORE INTO raw_message_entity(l1_id,entity_id) VALUES(?,?)')
              const exists = db.prepare('SELECT 1 AS ok FROM raw_message WHERE l1_id=? LIMIT 1')
              for (const l1Id of l1Refs) {
                if (!exists.get(l1Id)) continue   // 未入库则跳过，避免 FK 失败
                for (const { eid: entId } of resolved) irme.run(l1Id, entId)
              }
            }
          }

          db.exec('COMMIT')
          return true
        } catch (err) {
          try { store.db.exec('ROLLBACK') } catch { /* ignore */ }
          stats.lastError = 'commit: ' + err.message
          throw err
        }
      })()

      return result
    } catch (err) {
      stats.lastError = 'commitEvent: ' + err.message
      throw err
    } finally {
      stats.lastCommitMs = Date.now() - t0
    }
  }

  // ================= 归一化（六不变式） =================

  function checkInvariants(db, { sources, canonicalId, namespace }) {
    // 0) 所有实体必须存在且 active
    const placeholders = [...sources, canonicalId].map(() => '?').join(',')
    const found = db.prepare(`SELECT count(*) c FROM entity WHERE entity_id IN (${placeholders}) AND status='active'`)
      .get(...sources, canonicalId).c
    const need = new Set([...sources, canonicalId]).size
    if (found !== need) throw new Error('invariant 0: some entities are missing or archived')

    // ③ canonical ∉ sources
    if (sources.includes(canonicalId)) throw new Error('invariant 3: canonical must not be among sources')

    for (const src of sources) {
      // ① 一个 source 至多属于一条 active 映射
      const dup = db.prepare(`SELECT m.mapping_id FROM norm_mapping_member mem
        JOIN norm_mapping m ON m.mapping_id=mem.mapping_id
        WHERE mem.source_fingerprint_id=? AND m.status='active' AND m.namespace=? LIMIT 1`).get(src, namespace)
      if (dup) throw new Error(`invariant 1: source ${src.slice(0, 12)}… already in active mapping`)

      // ②b source 不得是任何其他 active 映射的 canonical（双向禁链）
      const chained = db.prepare(`SELECT mapping_id FROM norm_mapping
        WHERE status='active' AND namespace=? AND canonical_entity_id=? LIMIT 1`).get(namespace, src)
      if (chained) throw new Error(`invariant 2b: source ${src.slice(0, 12)}… is another mapping's canonical`)
    }

    // ② canonical 不得是任何 active 映射的 member
    const asMember = db.prepare(`SELECT m.mapping_id FROM norm_mapping_member mem
      JOIN norm_mapping m ON m.mapping_id=mem.mapping_id
      WHERE mem.source_fingerprint_id=? AND m.status='active' LIMIT 1`).get(canonicalId)
    if (asMember) throw new Error('invariant 2: canonical is already a member of another active mapping')

    // ④ 同 namespace（由调用方保证 resolve 实体都在同 ns；这里再校验一次）
    const nsSet = new Set(db.prepare(`SELECT DISTINCT namespace FROM entity WHERE entity_id IN (${placeholders})`)
      .all(...sources, canonicalId).map((r) => r.namespace))
    if (nsSet.size > 1) throw new Error('invariant 4: entities span multiple namespaces')
  }

  /**
   * 记录软归一一跳映射。
   * @param {{source_entity_ids?:string[], alias_names?:string[], canonical_entity_id?:string,
   *          canonical_name?:string, entity_type?:string, distinct_key?:string,
   *          rationale:string, confidence?:number, namespace?:string}} input
   */
  async function normalizeEntities(input) {
    await store.warmup
    if (!store.db) throw new Error('store not ready')
    const namespace = input.namespace || ns
    const db = store.db

    // 源：entity_id 并集（alias_names 先解析）
    const sources = new Set(input.source_entity_ids || [])
    for (const a of input.alias_names || []) {
      const n = normName(a)
      const row = db.prepare(`SELECT entity_id FROM entity_alias WHERE alias=? AND namespace=? AND status='active'`).get(n, namespace)
      if (!row) throw new Error(`alias_unresolved: ${a}`)
      sources.add(row.entity_id)
    }
    const sourceIds = [...sources]
    if (!sourceIds.length) throw new Error('at least one of source_entity_ids / alias_names is required')

    // 规范实体
    let canonicalId = input.canonical_entity_id
    if (!canonicalId) {
      if (!input.canonical_name) throw new Error('canonical_entity_id or canonical_name is required')
      canonicalId = ensureEntity(db, {
        canonical: input.canonical_name,
        entity_type: input.entity_type || 'concept',
        distinct_key: input.distinct_key,
        namespace,
      })
    }

    if (!input.rationale) throw new Error('rationale is required')

    try {
      db.exec('BEGIN IMMEDIATE')
      checkInvariants(db, { sources: sourceIds, canonicalId, namespace })

      const mid = 'map_' + hash32(`${namespace}|${canonicalId}|${sourceIds.slice().sort().join(',')}|${Date.now()}`)
      const mappingHash = hash32(`${namespace}|${canonicalId}|${sourceIds.slice().sort().join(',')}|${input.rationale}`)
      // ★对齐服务版：request_hash / rationale_json / band / confidence / created_by / owner_persona_id 全部 NOT NULL
      db.prepare(`INSERT INTO norm_mapping(mapping_id,request_hash,canonical_entity_id,canonical_origin,
                    rationale_json,similarity,band,confidence,status,supersedes_mapping_id,
                    created_by,owner_persona_id,namespace,created_at)
                  VALUES(?,?,?,?,?,?,?,?, 'active', NULL, ?,?,?,?)`)
        .run(mid, mappingHash, canonicalId,
             input.canonical_entity_id ? 'existing' : 'new',
             typeof input.rationale === 'string' ? input.rationale : JSON.stringify(input.rationale ?? ''),
             input.similarity ?? null,
             input.band === 'exempt' ? 'exempt' : 'normalize',
             input.confidence ?? 1.0,
             input.created_by || 'agent',
             input.owner_persona_id || owner,
             namespace, Date.now())
      // ★对齐服务版：is_canonical_self / rank 均 NOT NULL
      const im = db.prepare('INSERT INTO norm_mapping_member(mapping_id,source_fingerprint_id,is_canonical_self,rank) VALUES(?,?,?,?)')
      sourceIds.forEach((s, i) => im.run(mid, s, 0, i))
      db.exec('COMMIT')
      stats.mappingsCreated++
      return { mapping_id: mid, canonical_entity_id: canonicalId, members: sourceIds, superseded_mapping_id: null }
    } catch (err) {
      try { db.exec('ROLLBACK') } catch { /* ignore */ }
      stats.lastError = 'normalize: ' + err.message
      throw err
    }
  }

  /** resolve_one：源指纹 → 规范实体（一跳） */
  function resolveOne(db, fp, namespace = ns) {
    const r = db.prepare(`SELECT m.canonical_entity_id
      FROM norm_mapping_member mem JOIN norm_mapping m ON m.mapping_id=mem.mapping_id
      WHERE mem.source_fingerprint_id=? AND m.status='active' AND m.namespace=?
      ORDER BY m.created_at DESC, m.mapping_id DESC LIMIT 1`).get(fp, namespace)
    return r ? r.canonical_entity_id : fp
  }

  /** resolve_group：自身 ∪ 规范 ∪ 同规范下全部 active 成员（L4/recall 必用） */
  function resolveGroup(db, fp, namespace = ns) {
    const canonical = resolveOne(db, fp, namespace)
    const members = db.prepare(`SELECT mem.source_fingerprint_id AS id
      FROM norm_mapping_member mem JOIN norm_mapping m ON m.mapping_id=mem.mapping_id
      WHERE m.status='active' AND m.namespace=? AND m.canonical_entity_id=?`).all(namespace, canonical)
    const set = new Set([fp, canonical, ...members.map((m) => m.id)])
    return [...set]
  }

  function snapshot() {
    return { ...stats }
  }

  /**
   * 写实体备注（实体表的「备注」字段：属性不明确的描述性内容）。
   *
   * 落地方式：不新增表（26 表对齐服务版），用一条 state 事件承载，
   * slot_key 固定为 `__entity_note__`，靠取代语义保证每个实体只有一条最新备注。
   *
   * 为什么这样做：
   *   - 服务版 entity 表没有 note 列，memory_meta.v 又是 INTEGER，存不了文本
   *   - 备注本质是"关于这个实体的一句话描述"，用事件表达最自然，也能被召回
   *   - slot_key 只做内部约定，不暴露给模型（模型只看 memory_write 的 note 参数）
   */
  async function setEntityNote(input) {
    const note = String(input?.note ?? '').trim()
    if (!note) return { ok: false, reason: 'empty note' }
    const canonical = String(input?.canonical ?? '').trim()
    if (!canonical) return { ok: false, reason: 'missing canonical' }
    const namespace = input.namespace || ns
    const ownerId = input.owner_persona_id || owner
    const entityType = String(input.entity_type || '').trim().toLowerCase().slice(0, 20) || 'other'
    try {
      await store.warmup
      if (!store.db) throw new Error('store not ready')
      const db = store.db
      ensurePersona(db, ownerId, namespace)
      // 备注只挂在实体上，不需要实体再被算进"事件实体组"
      return commitEvent({
        entities: [{ canonical, entity_type: entityType, role: 'participant' }],
        essence: note,
        event_type: 'state',
        slot_key: '__entity_note__',
        event_ts: input.event_ts || Date.now(),
        namespace,
        owner_persona_id: ownerId,
        _internal: true,
      })
    } catch (err) {
      return { ok: false, reason: err.message }
    }
  }

  /** 读实体备注（最新一条 current 的 __entity_note__ 事件） */
  function getEntityNote(entityId) {
    try {
      const r = store.db.prepare(`
        SELECT essence FROM event
        WHERE event_type='state' AND slot_key='__entity_note__'
          AND record_state='current' AND timeline_state='active'
          AND primary_entity_id=?
        ORDER BY event_ts DESC LIMIT 1
      `).get(entityId)
      return r ? r.essence : ''
    } catch { return '' }
  }

  /** 批量读备注：{entity_id: note} */
  function getEntityNotes(entityIds) {
    const out = {}
    if (!Array.isArray(entityIds) || !entityIds.length) return out
    try {
      const stmt = store.db.prepare(`
        SELECT primary_entity_id, essence FROM event
        WHERE event_type='state' AND slot_key='__entity_note__'
          AND record_state='current' AND timeline_state='active'
          AND primary_entity_id=?
        ORDER BY event_ts DESC LIMIT 1
      `)
      for (const id of entityIds) {
        const r = stmt.get(id)
        if (r) out[id] = r.essence
      }
    } catch { /* 吞 */ }
    return out
  }

  return { commitEvent, normalizeEntities, resolveOne, resolveGroup, ensureEntity, ensurePersona, deriveEntityId, setEntityNote, getEntityNote, getEntityNotes, snapshot }
}
