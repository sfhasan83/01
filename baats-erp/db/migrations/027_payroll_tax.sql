-- =============================================================================
-- Phase 6p: payroll depth. The employee's tax details beyond a code or a rate:
-- the US Form W-4 (steps 2 to 4) and work state, the Canadian province and TD1
-- claims, the German tax class and church tax.
-- =============================================================================
ALTER TABLE hr.contracts ADD COLUMN tax_profile jsonb NOT NULL DEFAULT '{}';
