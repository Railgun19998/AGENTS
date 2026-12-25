/** Host protocol applies to independent verification only, including custom verifier instructions. */
import type { PlanStep } from './model.ts'

export function verificationProtocol(step: PlanStep): string {
  const scenarios = step.acceptance_items?.length
    ? ' 按 acceptance_items 逐项另填 delivery.scenarios。item_id 原样引用场景编号，artifact_ids 列出实际联合测试的候选成果。environment 如实区分 real、device、simulation、emulator。记录方法、输入、预期、实际、复现步骤和未测部分，cases 为实际用例数，passed 或 failed 必须大于零。未测填 pending 并说明原因，允许后补也不得改写实测事实。'
    : ''
  return ' 独立操作界面或接口，复测原缺陷、受影响项及联合场景。运行前核对实际工作目录、模块加载路径、数据库和输出目录。需要写数据时仅用获准临时区的临时库或副本，只读时不写入。停止并仅清理本次创建的资源。' +
    ' 根据 verification_evidence 逐项核实，未变化且有效的通过记录可在 delivery.retained_check_ids 引用原编号。换版后须重新检查。仅在独立核对差异不影响结果时，可为已登记的新版本填写 checks[].review_of，列明原 check_id、difference 和 rationale。不得整批沿用旧结论。' +
    ' 如有运行写入，用 delivery.runtime_changes 说明确切相对路径、归属、操作、停机结果和证据。越界或原数据覆盖须单列报告，不回滚或隐瞒。补验查实处置后才填 delivery.incident_reviews 的 incident_id、evidence 和 resolution。' +
    (step.acceptance_items?.length ? ' 补验场景须限于 verification_evidence.scenario_inputs 对应的原交接范围。' : '') + scenarios
}
