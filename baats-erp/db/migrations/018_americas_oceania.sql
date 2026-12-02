-- =============================================================================
-- Phase 6g: the United States, Canada, Australia and New Zealand. Contributions
-- with yearly limits: a wage base (US Social Security, Canada's CPP and EI, the
-- NZ ACC earners' levy) and a yearly threshold (US Additional Medicare Tax, CPP2).
-- =============================================================================

ALTER TABLE hr.contribution_rules
  ADD COLUMN annual_cap numeric(20,3) CHECK (annual_cap IS NULL OR annual_cap > 0),
  ADD COLUMN annual_threshold numeric(20,3) CHECK (annual_threshold IS NULL OR annual_threshold >= 0);
