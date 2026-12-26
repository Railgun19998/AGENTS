/** Host protocol applies to independent verification only, including custom verifier instructions. */
import type { PlanStep } from './model.ts'

export function verificationProtocol(step: PlanStep, recheck = true, supplement = true): string {
  const outcome = '完成约定检查后工单报 ready，即使检查或场景失败也如实记 failed。无法继续才报 blocked 或 failed，并仍提交已取得的逐项证据和未测范围。' + (recheck ? '复验原失败时填 resolution，说明修复内容、原反例与实测变化，不能用重试覆盖失败。' : '')
  const scenarios = step.acceptance_items?.length
    ? ' 按 acceptance_items 逐项另填 delivery.scenarios。item_id 原样引用场景编号，artifact_ids 列出实际联合测试的候选成果。归因明确的联合失败在 responsible_artifact_id 指定实际责任成果，原因不明时省略并记录待核查原因。environment 如实区分 real、device、simulation、emulator。记录方法、输入、预期、实际、复现步骤和未测部分，cases 为实际用例数，passed 或 failed 必须大于零。未测填 pending 并说明原因，允许后补也不得改写实测事实。'
    : ''
  return ' ' + outcome + ' 独立操作界面或接口，复测原缺陷、受影响项及联合场景。运行前核对实际工作目录、模块加载路径、数据库和输出目录。需要写数据时仅用获准临时区的临时库或副本，只读时不写入。收尾时停止本次启动的服务和测试进程，关闭文件和数据库连接。只可清理自己在获准临时区内创建的内容，报告未能释放的资源。' +
    ' 根据 verification_evidence 逐项核实，未变化且有效的通过记录可在 delivery.retained_check_ids 引用原编号。显式复用的历史成果、本次版本或条件变化影响的项目及联合场景须重新检查。仅在独立核对差异不影响结果时，可为已登记的新版本填写 checks[].review_of，列明原 check_id、difference 和 rationale。不得整批沿用旧结论。' +
    ' 如有运行写入，用 delivery.runtime_changes 说明确切相对路径、归属、操作、停机结果和证据。越界或原数据覆盖须单列报告，不回滚或隐瞒。' +
    (step.release_after_verification?.length ? ' 指定成员的空闲进程由宿主在本轮全部工作完成后释放，总控核对回执。报告当前观测状态，不自行终止、等待或提前判定退出。' : '') +
    (supplement ? '补验查实处置后才填 delivery.incident_reviews 的 incident_id、evidence 和 resolution。' : '') +
    (supplement && step.acceptance_items?.length ? ' 补验场景须限于 verification_evidence.scenario_inputs 对应的原交接范围。' : '') + scenarios
}
