/** Whether shoppers can place a pickup order at a store under the current rollout. */
export function allowsPickup(branch: { id: string; pickupEnabled: boolean }, pilotBranchId?: string): boolean {
  return branch.pickupEnabled && (!pilotBranchId || branch.id === pilotBranchId);
}
