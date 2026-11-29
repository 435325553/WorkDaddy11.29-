'use strict';

/**
 * 会话分组（WorkBuddy "spaces" / 侧边栏自定义文件夹，如「中青看点」）归属同步。
 *
 * 背景：WorkDaddy 的会话复制（SESSION_COPY_COLUMNS）不带 sessions.space_id，
 * 所以复制到目标账号的会话会掉回按日期自动分组。本模块在会话复制完成后，
 * 按「分组名称」把源会话的分组归属映射到目标账号：
 *   - 目标账号已有同名分组 -> 直接复用其 id，绝不新建 "(2)" 副本；
 *   - 目标账号没有同名分组 -> 跳过该会话（不擅自造分组），交由官方客户端管理。
 *
 * 只处理用户自建分组（source_kind='user'）。seed 分组是官方按工作目录/日期
 * 自动生成的，账号间本就应该独立，不参与同步。
 *
 * 本模块是纯计算：不碰数据库、不碰凭据、不切账号。SQL 写入由 daemon.js 执行，
 * 以便复用其 user_id 身份断言与会话锁。
 */

const SPACE_NAME_MAX = 200;

function isUid(value) {
  return typeof value === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(value);
}

function normalizeName(value) {
  return typeof value === 'string' ? value.trim().slice(0, SPACE_NAME_MAX) : '';
}

/**
 * 计算需要写入的 space_id 归属。
 * @param {Array} sourceRows  源会话行，需含 { id, user_id, space_id }
 * @param {Array} targetRows  目标会话行，需含 { id, user_id, space_id }
 * @param {Array} sourceSpaces 源账号 spaces 行，需含 { id, name, source_kind, user_id }
 * @param {Array} targetSpaces 目标账号 spaces 行，同上
 * @param {Map<string,string>} idMap 源会话 id -> 目标会话 id
 * @returns {Array<{targetId:string, spaceId:string, spaceName:string}>}
 */
function planSpaceAssignments(sourceRows, targetRows, sourceSpaces, targetSpaces, idMap) {
  const sourceUid = String((sourceRows[0] || {}).user_id || '');
  const targetUid = String((targetRows[0] || {}).user_id || '');
  if (!isUid(sourceUid) || !isUid(targetUid) || sourceUid === targetUid) return [];

  const sourceById = new Map(sourceRows.map(row => [String(row.id), row]));
  const targetById = new Map(targetRows.map(row => [String(row.id), row]));
  const sourceSpaceById = new Map(sourceSpaces
    .filter(s => String(s.user_id) === sourceUid && String(s.source_kind || '') === 'user')
    .map(s => [String(s.id), s]));

  // 目标账号分组名索引。含 user 与 seed，只要名字一致就复用，避免生成 "(2)" 副本。
  const targetSpaceByName = new Map();
  for (const s of targetSpaces) {
    if (String(s.user_id) !== targetUid) continue;
    const name = normalizeName(s.name);
    if (name && !targetSpaceByName.has(name)) targetSpaceByName.set(name, String(s.id));
  }

  const result = [];
  const seen = new Set();
  for (const [sourceId, targetId] of idMap) {
    if (!targetById.has(targetId) || seen.has(targetId)) continue;
    const sourceRow = sourceById.get(sourceId);
    if (!sourceRow) continue;
    const sourceSpaceId = String(sourceRow.space_id || '');
    if (!sourceSpaceId) continue;
    const sourceSpace = sourceSpaceById.get(sourceSpaceId);
    if (!sourceSpace) continue; // seed 分组或已删除分组，不处理
    const name = normalizeName(sourceSpace.name);
    const targetSpaceId = targetSpaceByName.get(name);
    if (!targetSpaceId) continue; // 目标没有同名分组，跳过
    // 目标会话已有分组归属则不覆盖：用户可能已在目标账号手动整理过。
    if (String((targetById.get(targetId) || {}).space_id || '')) continue;
    seen.add(targetId);
    result.push({ targetId, spaceId: targetSpaceId, spaceName: name });
  }
  return result;
}

/**
 * 全账号汇聚规划：把「同一会话（lineage）在任一账号上的命名分组归属」
 * 作为权威，补齐它在其他账号副本上的归属。
 *
 * 背景：WorkDaddy 的自动复制是「切出账号 -> 切入账号」单向的。若切出账号
 * 本身把会话放在日期分组（seed），命名分组归属就永远同步不过去，导致同一
 * 会话在 A 账号是「中青看点」、在 B/C 账号却掉进日期分组。本函数改为扫描
 * 所有账号，取命名分组（source_kind='user'）为权威归属，回写所有副本。
 *
 * @param {Array} members 每个 lineage 的副本列表：
 *   [{ lineageId, copies: [{ uid, sessionId, spaceId }] }]
 * @param {Array} spaceRows 所有账号的 spaces 行（完整字段，含 device_id / sort_order）：
 *   [{ id, user_id, name, source_kind, device_id, sort_order, ... }]
 * @param {Object} options { createMissing:boolean } 目标缺同名分组时是否新建
 * @returns {Object} {
 *   assignments: [{uid, sessionId, spaceId, spaceName, reason}],
 *   createSpaces: [{tempId, uid, name, deviceId, sortOrder, sourceSpaceId}]
 * }
 *   createSpaces 的 tempId 以 "new:" 开头；daemon 新建后用真实 id 替换 assignments.spaceId。
 */
function planGlobalSpaceAssignments(members, spaceRows, options = {}) {
  const createMissing = options.createMissing === true;
  // 每个账号的分组 id -> 完整行；以及 分组名 -> id（仅未删除）
  const spacesByUid = new Map();
  for (const s of (Array.isArray(spaceRows) ? spaceRows : [])) {
    const uid = String(s.user_id || '');
    if (!uid) continue;
    if (!spacesByUid.has(uid)) spacesByUid.set(uid, { byId: new Map(), byName: new Map(), maxSort: 0 });
    const idx = spacesByUid.get(uid);
    const name = normalizeName(s.name);
    idx.byId.set(String(s.id), s);
    if (name && !idx.byName.has(name)) idx.byName.set(name, String(s.id));
    const so = Number(s.sort_order || 0);
    if (so > idx.maxSort) idx.maxSort = so;
  }

  const assignments = [];
  const createSpaces = [];
  const seenSession = new Set();
  const pendingCreates = new Map(); // key=uid|name -> tempId
  let createSeq = 0;

  for (const lineage of (Array.isArray(members) ? members : [])) {
    const copies = Array.isArray(lineage && lineage.copies) ? lineage.copies : [];
    if (copies.length < 2) continue; // 单副本无需同步

    // 收集该 lineage 上所有「命名分组」归属，按分组名统计，取出现最多者。
    // 同时记住该命名分组的源行（用于新建时继承 device_id 等）。
    const nameVotes = new Map();
    const nameSourceSpace = new Map();
    for (const c of copies) {
      const idx = spacesByUid.get(String(c.uid || ''));
      const space = idx && idx.byId.get(String(c.spaceId || ''));
      if (!space || String(space.source_kind || '') !== 'user') continue;
      const name = normalizeName(space.name);
      if (!name) continue;
      nameVotes.set(name, (nameVotes.get(name) || 0) + 1);
      if (!nameSourceSpace.has(name)) nameSourceSpace.set(name, space);
    }
    if (!nameVotes.size) continue; // 没有任何账号归到命名分组，不动
    let authoritativeName = '';
    let maxVotes = 0;
    for (const [name, votes] of nameVotes) {
      if (votes > maxVotes) { maxVotes = votes; authoritativeName = name; }
    }
    if (!authoritativeName) continue;
    const sourceSpace = nameSourceSpace.get(authoritativeName);

    // 对每个副本：目标没有同名分组 -> 视选项新建或跳过；当前不在权威分组 -> 回写。
    for (const c of copies) {
      const uid = String(c.uid || '');
      const sessionId = String(c.sessionId || '');
      const key = JSON.stringify([uid, sessionId]);
      if (seenSession.has(key)) continue;
      const idx = spacesByUid.get(uid);
      if (!idx) continue;

      let targetSpaceId = idx.byName.get(authoritativeName);
      if (!targetSpaceId && createMissing) {
        const createKey = uid + '|' + authoritativeName;
        if (pendingCreates.has(createKey)) {
          targetSpaceId = pendingCreates.get(createKey);
        } else {
          const tempId = 'new:' + (++createSeq);
          pendingCreates.set(createKey, tempId);
          createSpaces.push({
            tempId,
            uid,
            name: authoritativeName,
            deviceId: String(sourceSpace && sourceSpace.device_id || ''),
            sortOrder: idx.maxSort + 1,
            sourceSpaceId: String(sourceSpace && sourceSpace.id || ''),
          });
          idx.maxSort += 1;
          targetSpaceId = tempId;
        }
      }
      if (!targetSpaceId) continue; // 目标账号没有同名分组且不新建，跳过
      if (String(c.spaceId || '') === targetSpaceId) continue; // 已归属，跳过
      seenSession.add(key);
      assignments.push({
        uid, sessionId, spaceId: targetSpaceId, spaceName: authoritativeName,
        reason: targetSpaceId.startsWith('new:') ? 'create-and-assign' : 'global-authoritative',
      });
    }
  }
  return { assignments, createSpaces };
}

/**
 * 删除/归档分组同步规划。
 * 源账号软删除了一个命名分组（deleted_at != -1），在其他账号找到同名分组，
 * 生成同步删除指令；同时列出需要清空 session.space_id 的会话，避免会话
 * 挂在已删除分组上。
 *
 * @param {Object} event 删除事件 { uid, spaceId, name, deletedAt }
 * @param {Array} spaceRows 所有账号的 spaces 行（含已删除）
 * @param {Array} sessionRows 可能受影响会话 [{ id, user_id, space_id }]
 * @returns {Object} { spaces: [{uid, spaceId, deletedAt}], sessions: [{id, uid}] }
 */
function planDeletionSync(event, spaceRows, sessionRows) {
  const sourceUid = String((event && event.uid) || '');
  const sourceSpaceId = String((event && event.spaceId) || '');
  const name = normalizeName(event && event.name);
  const deletedAt = Number((event && event.deletedAt) || 0) || Date.now();
  if (!sourceUid || !sourceSpaceId || !name) return { spaces: [], sessions: [] };

  // 找其他账号的同名、未删除分组。
  const targets = [];
  for (const s of (Array.isArray(spaceRows) ? spaceRows : [])) {
    const uid = String(s.user_id || '');
    if (uid === sourceUid) continue;
    if (normalizeName(s.name) !== name) continue;
    if (Number(s.deleted_at || -1) !== -1) continue; // 已删除，跳过
    targets.push({ uid, spaceId: String(s.id), name, deletedAt });
  }
  if (!targets.length) return { spaces: [], sessions: [] };

  // 需要清空的会话：归属在上面任一待删分组上的会话。
  const targetSpaceIds = new Set(targets.map(t => t.spaceId));
  const sessions = [];
  for (const row of (Array.isArray(sessionRows) ? sessionRows : [])) {
    const sid = String(row.space_id || '');
    if (targetSpaceIds.has(sid)) sessions.push({ id: String(row.id), uid: String(row.user_id || '') });
  }
  return { spaces: targets, sessions };
}

module.exports = { normalizeName, planSpaceAssignments, planGlobalSpaceAssignments, planDeletionSync };
