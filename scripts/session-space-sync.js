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

module.exports = { normalizeName, planSpaceAssignments };
