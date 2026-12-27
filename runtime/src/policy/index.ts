export class HeadlessApprovalPolicy {
  decide(action: string, budgetRemaining: number): 'approve' | 'deny' | 'ask' {
    if (budgetRemaining <= 0) return 'deny';
    return 'ask';
  }
}
