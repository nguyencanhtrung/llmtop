// The shape every provider's plan quota is reduced to (see src/quota.mjs): windows of used percent and reset time.
export const num = (v) => (typeof v === "number" && Number.isFinite(v) ? v : null);
export const quotaProvider = (id, over = {}) => ({ id, plan: null, updatedAt: null, status: "empty", groups: [], extras: {}, ...over });
