-- Treasury pays several invoices in one go. A payment groups approved invoices of the
-- SAME vendor and the SAME branch, with one transfer (account, method, reference, proof).
-- It can be saved as a draft first ("Simpan draf") and paid later ("Bayar dan Kirim").
--
-- An invoice is in at most one payment: invoices.payment_id. While the payment is a draft
-- the invoice stays 'approved'; when it is paid, every invoice in it becomes 'paid'.
CREATE TABLE payments (
  id                 BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  company_id         BIGINT NOT NULL REFERENCES companies(id),
  branch_name        TEXT NOT NULL,
  status             TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'paid')),

  paid_to_account    SMALLINT CHECK (paid_to_account IN (1, 2)),
  payment_method     TEXT CHECK (payment_method IN ('RTGS/SKN', 'BI-FAST', 'Giro/Cek')),
  payment_reference  TEXT,
  proof_name         TEXT,          -- payment proof PDF (may be attached while still a draft)
  proof_key          TEXT,
  proof_size         INTEGER,

  created_by         BIGINT NOT NULL REFERENCES users(id),
  created_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  paid_by            BIGINT REFERENCES users(id),
  paid_at            TIMESTAMPTZ,

  CHECK (status <> 'paid' OR (paid_by IS NOT NULL AND paid_at IS NOT NULL AND paid_to_account IS NOT NULL
                              AND payment_method IS NOT NULL AND payment_reference IS NOT NULL
                              AND proof_key IS NOT NULL))
);

ALTER TABLE invoices ADD COLUMN payment_id BIGINT REFERENCES payments(id) ON DELETE SET NULL;
CREATE INDEX invoices_payment_idx ON invoices (payment_id);
