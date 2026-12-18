-- AP's document checklist is saved with the decision, and a rejected invoice is no
-- longer edited in place: "Kirim ulang" creates a brand-new invoice that points back to it.
--
-- ap_checks:        {"purchase_order": "ok", "delivery_note": "bad", ...} from AP's review
--                   ("ok" = ticked, "bad" = crossed; a missing key = not checked).
-- resubmission_of:  the rejected invoice this one replaces. A rejected invoice can be
--                   resubmitted only once (the unique index), and it stays as it is.
ALTER TABLE invoices ADD COLUMN ap_checks JSONB;
ALTER TABLE invoices ADD COLUMN resubmission_of BIGINT REFERENCES invoices(id);
CREATE UNIQUE INDEX invoices_resubmission_of_idx ON invoices (resubmission_of) WHERE resubmission_of IS NOT NULL;
