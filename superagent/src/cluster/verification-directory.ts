/** Reserved at the project root. A model never chooses this path or the round number. */
export const VERIFICATION_REPORTS_DIR = 'verification-reports'

export function isVerificationReportPath(relative: string) {
  const name = relative.split(/[\\/]/).find(part => part && part !== '.')
  return name?.toLowerCase() === VERIFICATION_REPORTS_DIR
}
