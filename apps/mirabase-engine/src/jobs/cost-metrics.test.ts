import { describe, expect, test } from "vitest"

import { callMicroUsd } from "../costs/call-spend.js"
import { estimateReservation } from "../developer-api/model-budget.js"
import { drainProviderCallTally } from "../observability/provider-call-tally.js"
import { safeRecord } from "../observability/provider-calls.js"
import { QueueStats } from "./queue-stats.js"
import { costRecords, resolveQueueMetricsConfig, startQueueMetricsEmitter } from "./queue-metrics.js"

// 全站每天的模型花费告警读的那一项（`Mirabase/Costs` 的 `ModelSpendMicroUsd`）：按价目表折算本进程每个周期发出的外部
// 模型调用，contract 和 on 都出；单次调用的折算与免费档配额的预留是同一个函数。

type Line = Record<string, unknown> & { readonly _aws: { readonly CloudWatchMetrics: readonly { readonly Namespace: string; readonly Dimensions: readonly string[][]; readonly Metrics: readonly { readonly Name: string; readonly Unit: string }[] }[] } }

async function emitOnce(mode: "on" | "contract", tally: () => { calls: number; errors: number; spendMicroUsd?: number }): Promise<Line[]> {
  const lines: string[] = []
  const config = resolveQueueMetricsConfig({ MIRABASE_METRICS_DEPLOYMENT: "svc", MIRABASE_QUEUE_METRICS_EMF: mode })
  if (config === undefined) throw new Error("metrics config")
  const emitter = startQueueMetricsEmitter({ config, stats: new QueueStats(() => 0), sink: (line) => lines.push(line), now: () => 1_700_000_000_000, providerTally: tally })
  await emitter.emit()
  await emitter.stop()
  return lines.map((line) => JSON.parse(line) as Line)
}

const costs = (lines: readonly Line[]) => lines.filter((line) => line._aws.CloudWatchMetrics[0]?.Namespace === "Mirabase/Costs")

describe("全站模型花费指标", () => {
  test("contract 和 on 都出一行：维度只有 Deployment，名字、单位写死；0 也出", async () => {
    for (const mode of ["on", "contract"] as const) {
      expect(costs(await emitOnce(mode, () => ({ calls: 3, errors: 0, spendMicroUsd: 1_234.4 }))), mode).toEqual([{
        _aws: { Timestamp: 1_700_000_000_000, CloudWatchMetrics: [{ Namespace: "Mirabase/Costs", Dimensions: [["Deployment"]], Metrics: [{ Name: "ModelSpendMicroUsd", Unit: "Count" }] }] },
        Deployment: "svc", ModelSpendMicroUsd: 1234,
      }])
      expect(costs(await emitOnce(mode, () => ({ calls: 0, errors: 0, spendMicroUsd: 0 })))).toMatchObject([{ ModelSpendMicroUsd: 0 }])
    }
    // 不带花费的计数器（老的测试替身）什么都不多出。
    expect(costs(await emitOnce("contract", () => ({ calls: 1, errors: 0 })))).toEqual([])
    expect(costRecords(undefined, "svc", 0)).toEqual([])
  })

  test("safeRecord 按价目表累加，取走后清零；没有用量的调用不加", () => {
    drainProviderCallTally()
    const day = new Date().toISOString().slice(0, 10)
    const asr = { stage: "asr", provider: "dashscope", model: "qwen-audio-3.1-asr-flash-filetrans", units: 36_000, unit: "seconds", estimated: false, outcome: "ok", latencyMs: 1 } as const
    const unknown = { stage: "answer", provider: "other", model: "mystery", inputTokens: 1_000_000, estimated: false, outcome: "ok", latencyMs: 1 } as const
    const failed = { stage: "answer", provider: "dashscope", model: "qwen-flash", estimated: false, outcome: "error", latencyMs: 1 } as const
    safeRecord(undefined, asr)
    safeRecord(undefined, unknown)
    safeRecord(undefined, failed)
    const tally = drainProviderCallTally()
    // 10 小时转写 1.26 美元；价目表外的模型按保守价 4 美元每百万 token。
    expect(tally).toEqual({ calls: 3, errors: 1, spendMicroUsd: 1_260_000 + 4_000_000 })
    expect(callMicroUsd(asr, day)).toBe(estimateReservation(asr, day).microUsd)
    expect(drainProviderCallTally()).toEqual({ calls: 0, errors: 0, spendMicroUsd: 0 })
  })
})
