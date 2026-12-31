/** Git worktree list --porcelain -z. Paths and lock reasons may contain newlines. */
export function parseWorktrees(list: string) {
  return list.split("\0\0").filter(Boolean).map(record => {
    const fields = record.split("\0");
    const value = (key: string) => fields.find(field => field.startsWith(key + " "))?.slice(key.length + 1);
    const root = value("worktree");
    if (!root) throw Error("无法解析 Git 工作树登记");
    return {
      root,
      head: value("HEAD"),
      ref: value("branch"),
      locked: fields.some(field => field === "locked" || field.startsWith("locked "))
    };
  });
}
