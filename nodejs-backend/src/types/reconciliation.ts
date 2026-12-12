/** Keyset position for reconciliation discovery: oldest first, ties by id. */
export type ReconciliationCursor = {
  createdAt: Date;
  id: string;
};

export type ReconciliationCandidate = {
  id: string;
  createdAt: Date;
};
