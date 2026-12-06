import { test } from "node:test"
import assert from "node:assert/strict"
import { classifyTask, beijingDay, runDailyTasks, TASK_PATHS } from "../src/tasks.mjs"

test("classifyTask: 分类规则", () => {
  assert.equal(classifyTask({ task_type: "QUERY_INPUT", repeat_count: 1, completed_count: 0 }), "query")
  assert.equal(classifyTask({ task_type: "QUERY_INPUT", repeat_count: 1, completed_count: 1 }), "done")
  assert.equal(classifyTask({ task_type: "PC_PUSH", repeat_count: 3, completed_count: 0 }), "report")
  assert.equal(classifyTask({ task_type: "DUAL_LOGIN", repeat_count: 1, completed_count: 0 }), "never")
  assert.equal(classifyTask({ task_type: "INVITATION", repeat_count: 1, completed_count: 0 }), "never")
  assert.equal(classifyTask({ task_type: "WHATEVER", repeat_count: 1, completed_count: 0 }), "unknown")
  assert.equal(classifyTask({ task_type: "PC_PUSH", repeat_count: 0, completed_count: 0 }), "unknown") // 额度未确认
  assert.equal(classifyTask({ task_type: "QUERY_INPUT", repeat_count: 1, completed_count: 0, display_terminal: ["mobile"] }), "terminal")
})

test("beijingDay: UTC+8 日界", () => {
  assert.equal(beijingDay(Date.parse("2026-12-06T15:30:00Z")), "2026-12-06")
  assert.equal(beijingDay(Date.parse("2026-12-06T16:00:00Z")), "2026-12-07")
})

test("runDailyTasks: 只完成可做任务，奖励汇总", async () => {
  const api = {
    post: async (path, body) => {
      if (path === TASK_PATHS.tasks) {
        return {
          groups: [
            { tasks: [
              { task_id: 1, task_type: "PC_PUSH", repeat_count: 1, completed_count: 0, reward_points: 100, reward_count: 1 },
              { task_id: 2, task_type: "DUAL_LOGIN", repeat_count: 1, completed_count: 0, reward_points: 500 },
              { task_id: 3, task_type: "PC_PUSH", repeat_count: 1, completed_count: 1 },
            ] },
          ],
        }
      }
      if (path === TASK_PATHS.complete && body.task_id === 1) return { reward_points: 100, reward_count: 1 }
      throw new Error("unexpected")
    },
  }
  const r = await runDailyTasks({ api, creds: { uid: `test-tasks-${Date.now()}-${Math.random().toString(36).slice(2)}` } })
  assert.equal(r.completed, 1)
  assert.equal(r.rewardPoints, 100)
  assert.equal(r.rewardDraws, 1)
  assert.equal(r.skipped, 1) // DUAL_LOGIN 跳过；task 3 已完成走 seen
})

test("runDailyTasks: 列表失败返回 listFailed", async () => {
  const api = { post: async () => { throw new Error("boom") } }
  const r = await runDailyTasks({ api, creds: { uid: `test-tasks2-${Date.now()}-${Math.random().toString(36).slice(2)}` } })
  assert.equal(r.listFailed, true)
  assert.equal(r.completed, 0)
})
