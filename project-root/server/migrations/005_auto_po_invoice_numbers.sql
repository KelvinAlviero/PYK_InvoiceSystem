-- PO and supplier invoice numbers are now created by the system, not typed by vendors:
--   PO:      PO-<year>-<number>  e.g. PO-2026-045. PYK is the buyer, so one counter for
--            all vendors, starting again at 1 each year (Jakarta time).
--   Invoice: INV-<number>        e.g. INV-00123. The vendor's own running count, taken
--            from companies.invoice_seq (the same number used in the invoice ID).
-- Older invoices keep the numbers that were typed in.
CREATE TABLE po_counters (
  year         INTEGER PRIMARY KEY,
  last_number  INTEGER NOT NULL
);
