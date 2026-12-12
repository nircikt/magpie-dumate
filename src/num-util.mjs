// src/num-util.mjs —— 上游数值归一的唯一口径。
//
// 第十四轮四个缺陷（code:null 假抽奖、reward_points:true 编造积分、顶层 0/0 当未知、
// 奖励口径不一致）根因都是「同一语义在三处各写各的」。这里提供两种明确语义，
// 禁止调用方再用裸 Number() 判断成功码或上报积分。

/** 宽松归一：只用于排序/计数等非上报场景，缺值当 0。
 *  Number(null)===0 在这类场景无害；绝不能用于「成功码」或「奖励积分」。 */
export function num(value) {
  const n = Number(value)
  return Number.isFinite(n) ? n : 0
}

/** 严格归一：厂商「没报」→ null；「报了 0」→ 0。
 *  null/undefined/布尔/数组/对象/空白串一律 null。 */
export function strictNullableNum(value) {
  if (value === null || value === undefined) return null
  if (typeof value === "boolean" || typeof value === "object") return null
  if (typeof value === "string" && !value.trim()) return null
  const n = Number(value)
  return Number.isFinite(n) ? n : null
}

/** 严格累加：奖励积分汇总用，非法值当 0，绝不把 true 当成 1 分。
 *  与 strictNullableNum 同为严格判定，只是缺值的缺省不同（累加必须给 0）。 */
export function strictNum(value) {
  return strictNullableNum(value) ?? 0
}
