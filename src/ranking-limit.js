/** New captures must cover the full board. Historical snapshots retain their actual size. */
export const RANK_SIZE = 10000;

export function rankingScope(snapshot) {
  const size = snapshot?.count ?? snapshot?.entries?.length;
  return size && size < RANK_SIZE ? `历史快照（${size} 条）` : `全球前 ${RANK_SIZE} 名`;
}
