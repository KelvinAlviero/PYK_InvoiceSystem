import { apiRequest } from '../../authService.js';
import { t } from '../../i18n.js';
import { rupiah } from '../components/invoiceShared.js';

// Vendor dashboard: the vendor's own invoices, loaded from the API.
// "Add new invoice" submits a new one; a rejected ("Tidak Sesuai") invoice can be
// opened, fixed and resubmitted; everything else opens read-only.

// What vendors see: Menunggu Verifikasi, Menunggu Pembayaran (both yellow), Lunas (green)
// and Tidak Sesuai (red). "Sesuai" means the same as waiting for payment to a vendor.
function statusLabel(status) {
    return t(`vendor.status.${status}`);
}

// The four summary boxes above the table. Clicking one shows only that status;
// clicking it again (or another box) changes or clears the filter.
const STAT_BOXES = ['submitted', 'approved', 'paid', 'rejected'];

// File types vendors may upload (the server checks the real contents too).
const ACCEPTED_FILES = '.pdf,.png,.jpg,.jpeg,application/pdf,image/png,image/jpeg';
// form field name -> API field name. PO and invoice numbers are not sent: the server creates them.
const TEXT_FIELDS = {
    'branch-name': 'branchName',
    'price': 'amount',
    'vendor-note': 'vendorNote'
};
const FILE_FIELDS = [
    { name: 'purchase-order', apiField: 'purchaseOrder', type: 'purchase_order', required: true },
    { name: 'good-receipt', apiField: 'goodsReceipt', type: 'goods_receipt', required: true },
    { name: 'supplier-invoice', apiField: 'supplierInvoice', type: 'supplier_invoice', required: true },
    { name: 'travel-note', apiField: 'deliveryNote', type: 'delivery_note', required: true },
    { name: 'tax-invoice', apiField: 'taxInvoice', type: 'tax_invoice', required: true },
    { name: 'notes', apiField: 'notesDocument', type: 'notes', required: false }
];

let invoices = [];
// The note may be at most 255 words (the server checks this too).
const NOTE_MAX_WORDS = 255;
let statusFilter = '';

function escapeHtml(value) {
    return String(value ?? '')
        .replaceAll('&', '&amp;')
        .replaceAll('<', '&lt;')
        .replaceAll('>', '&gt;')
        .replaceAll('"', '&quot;')
        .replaceAll("'", '&#039;');
}

// Amount box, Indonesian style: dots between thousands and a comma for cents.
// 1000 -> "1.000", 48500000,5 -> "48.500.000,5".
function formatAmount(value) {
    const [whole, decimals] = String(value ?? '').replace(/[^\d,]/g, '').split(',');
    const grouped = (whole.replace(/^0+(?=\d)/, '') || '').replace(/\B(?=(\d{3})+(?!\d))/g, '.');
    return decimals === undefined ? grouped : `${grouped || '0'},${decimals.slice(0, 2)}`;
}

// "48.500.000,5" -> "48500000.5" (what the API expects).
function amountForApi(text) {
    return text.replaceAll('.', '').replace(',', '.');
}

// A number from the API ("48500000.50") -> what the amount box shows ("48.500.000,5").
function amountForForm(value) {
    return formatAmount(String(Number(value)).replace('.', ','));
}

function renderStats() {
    return STAT_BOXES.map((status) => {
        const count = invoices.filter((invoice) => invoice.status === status).length;
        return `
            <button class="vendor-stat" type="button" data-status="${status}" aria-pressed="${statusFilter === status}">
                <span class="vendor-stat-label">${escapeHtml(t(`vendor.stat.${status}`))}</span>
                <span class="vendor-stat-count">${count}</span>
            </button>
        `;
    }).join('');
}

function renderRows() {
    if (!invoices.length) {
        return `<tr><td colspan="7">${escapeHtml(t('vendor.empty'))}</td></tr>`;
    }
    // data-invoice-index always points into the full list, so filtering does not break "View".
    const rows = invoices
        .map((invoice, index) => ({ invoice, index }))
        .filter(({ invoice }) => !statusFilter || invoice.status === statusFilter);
    if (!rows.length) {
        return `<tr><td colspan="7">${escapeHtml(t('vendor.emptyFilter', { status: statusLabel(statusFilter) }))}</td></tr>`;
    }
    return rows.map(({ invoice, index }) => `
        <tr>
            <td>${escapeHtml(invoice.invoice_code)}</td>
            <td>${escapeHtml(invoice.branch_name)}</td>
            <td>${escapeHtml(invoice.po_number)}</td>
            <td>${rupiah(invoice.amount)}</td>
            <td><span class="table-status" data-status="${escapeHtml(invoice.status)}">${escapeHtml(statusLabel(invoice.status))}</span></td>
            <td>${escapeHtml(invoice.status === 'rejected'
                ? (invoice.resubmitted_as ? t('vendor.resubmittedAs', { code: invoice.resubmitted_as }) : invoice.ap_note)
                : (invoice.revision > 1 ? t('common.revision', { n: invoice.revision }) : '-'))}</td>
            <td><button class="table-action" type="button" data-invoice-index="${index}">
                ${invoice.status === 'rejected' && !invoice.resubmitted_as ? t('vendor.revise') : t('vendor.view')}
            </button></td>
        </tr>
    `).join('');
}

// Status tracker in the invoice pop-up: 4 numbered dots joined by a line, labels above.
// The line and dots are red up to the step the invoice is at; later steps stay grey.
// A rejected invoice stops at step 2, shown as "Tidak Sesuai".
const PROGRESS_STEPS = ['progress.submitted', 'progress.awaitingVerification', 'progress.awaitingPayment', 'progress.paid'];
const PROGRESS_POSITION = { submitted: 2, rejected: 2, approved: 3, paid: 4 };

function renderProgress(status) {
    const current = PROGRESS_POSITION[status] ?? 1;
    const isRejected = status === 'rejected';
    const steps = PROGRESS_STEPS.map((key, index) => {
        const step = index + 1;
        const state = step < current ? 'is-done' : step === current ? 'is-current' : '';
        const label = isRejected && step === current ? t('status.rejected') : t(key);
        return `
            <li class="invoice-progress-step ${state} ${isRejected && step === current ? 'is-rejected' : ''}"
                ${step === current ? 'aria-current="step"' : ''}>
                <span class="invoice-progress-label">${escapeHtml(label)}</span>
                <span class="invoice-progress-dot">${step}</span>
            </li>
        `;
    }).join('');
    return `<ol class="invoice-progress" style="--progress: ${(current - 1) / (PROGRESS_STEPS.length - 1)}"
        aria-label="${escapeHtml(t('progress.label'))}">${steps}</ol>`;
}

// "Selamat pagi/siang/sore/malam" by the clock on the user's own device:
// pagi 04:00-10:59, siang 11:00-14:59, sore 15:00-17:59, malam 18:00-03:59.
function greetingKey(date = new Date()) {
    const hour = date.getHours();
    if (hour >= 4 && hour < 11) return 'vendor.greeting.morning';
    if (hour >= 11 && hour < 15) return 'vendor.greeting.midday';
    if (hour >= 15 && hour < 18) return 'vendor.greeting.afternoon';
    return 'vendor.greeting.night';
}

// For now the name is the part of the email before "@" (Bandit@gmail.com -> Bandit).
function displayName(user) {
    return String(user?.email ?? '').split('@')[0];
}

// Display for the vendor dashboard
export function UserView(user = null) {
    const name = displayName(user);
    return `
        <section class="box top-box" >
            <p class="top-box-greeting">
                <span>${escapeHtml(t(greetingKey()))}</span>
                ${name ? `<strong>${escapeHtml(name)}</strong>` : ''}
            </p>
            <button class="invoice-button" type="button" aria-controls="invoice-modal" aria-expanded="false">
                <span class="invoice-button-mark" aria-hidden="true">+</span>
                <span>${t('vendor.add')}</span>
            </button>
        </section>
        <section class="vendor-stats" aria-label="${t('vendor.statsLabel')}">
            ${renderStats()}
        </section>
        <section class="box center-box" aria-label="${t('vendor.tableCaption')}">
            <div class="invoice-table-wrapper">
                <table class="invoice-table">
                    <caption class="visually-hidden">${t('vendor.tableCaption')}</caption>
                    <thead>
                        <tr>
                            <th scope="col">${t('vendor.col.id')}</th>
                            <th scope="col">${t('vendor.col.branch')}</th>
                            <th scope="col">${escapeHtml(t('vendor.col.po'))}</th>
                            <th scope="col">${t('vendor.col.total')}</th>
                            <th scope="col">${t('vendor.col.status')}</th>
                            <th scope="col">${t('vendor.col.notes')}</th>
                            <th scope="col">${t('vendor.col.action')}</th>
                        </tr>
                    </thead>
                    <tbody class="invoice-table-body">
                        <tr><td colspan="7">${t('common.loading')}</td></tr>
                    </tbody>
                </table>
            </div>
        </section>
        <div class="invoice-modal-backdrop" aria-hidden="true"></div>
        <section class="invoice-modal" id="invoice-modal" role="dialog" aria-modal="true" aria-labelledby="invoice-modal-title" aria-hidden="true" inert>
            <header class="invoice-modal-header">
                <h2 id="invoice-modal-title">${t('vendor.modal.add')}</h2>
                <button class="invoice-modal-close" type="button" aria-label="${t('vendor.modal.close')}">X</button>
            </header>
            <form class="invoice-form">
                <div class="invoice-progress-wrap" hidden></div>
                <p class="invoice-form-review" hidden></p>
                <div class="invoice-form-body">
                    <fieldset class="invoice-details">
                        <legend>${t('vendor.details')}</legend>
                        <label>
                            ${t('vendor.branch')}
                            <select name="branch-name" required>
                                <option value="" selected disabled>${t('vendor.chooseBranch')}</option>
                            </select>
                        </label>
                        <label>
                            ${t('vendor.price')}
                            <input type="text" name="price" inputmode="decimal" autocomplete="off"
                                pattern="[0-9]{1,3}(\\.[0-9]{3})*(,[0-9]{1,2})?" placeholder="1.000.000" required>
                        </label>
                        <div class="auto-number-field">
                            <span id="po-number-label">${t('vendor.po')}</span>
                            <span class="auto-number">
                                <span class="auto-number-prefix" aria-hidden="true">PO</span>
                                <input type="text" name="po-number" readonly tabindex="-1"
                                    aria-labelledby="po-number-label" aria-describedby="auto-number-help">
                            </span>
                        </div>
                        <div class="auto-number-field">
                            <span id="invoice-number-label">${t('vendor.invoiceNumber')}</span>
                            <span class="auto-number">
                                <span class="auto-number-prefix" aria-hidden="true">INV</span>
                                <input type="text" name="invoice-number" readonly tabindex="-1"
                                    aria-labelledby="invoice-number-label" aria-describedby="auto-number-help">
                            </span>
                        </div>
                        <p class="auto-number-help" id="auto-number-help">${t('vendor.autoNumberHelp')}</p>
                        <label>
                            ${t('vendor.note')}
                            <input type="text" name="vendor-note" maxlength="2000" aria-describedby="vendor-note-words">
                            <span class="vendor-note-words" id="vendor-note-words">${t('vendor.noteWords', { count: 0, max: NOTE_MAX_WORDS })}</span>
                        </label>
                    </fieldset>
                    <fieldset class="invoice-documents">
                        <legend>${t('vendor.documents')}</legend>
                        ${FILE_FIELDS.map((file) => `
                            <label class="file-field" data-doc-type="${file.type}">
                                <span class="file-field-title">
                                    ${escapeHtml(t(`vendor.file.${file.name}`))}
                                    <span class="file-mark" hidden></span>
                                </span>
                                <input type="file" name="${file.name}" accept="${ACCEPTED_FILES}" ${file.required ? 'required' : ''}>
                            </label>
                        `).join('')}
                    </fieldset>
                </div>
                <p class="invoice-form-message" role="alert" hidden></p>
                <div class="invoice-form-actions">
                    <button class="invoice-cancel" type="button">${t('common.cancel')}</button>
                    <button class="invoice-resubmit-start" type="button" hidden>${t('vendor.resubmit')}</button>
                    <button class="invoice-submit" type="submit">${t('vendor.submit')}</button>
                </div>
            </form>
        </section>

        <!-- Confirmation before sending (same look as AP Verification and Treasury). -->
        <div class="payment-confirmation-backdrop" id="invoice-confirmation-modal" hidden>
            <section class="payment-confirmation-dialog" role="dialog" aria-modal="true"
                aria-labelledby="invoice-confirmation-title" aria-describedby="invoice-confirmation-message">
                <div class="payment-confirmation-icon" aria-hidden="true">?</div>
                <h2 id="invoice-confirmation-title">${t('vendor.confirmTitle')}</h2>
                <p id="invoice-confirmation-message"></p>
                <div class="payment-confirmation-actions">
                    <button class="payment-confirmation-cancel" type="button">${t('common.cancel')}</button>
                    <button class="payment-confirmation-accept" type="button">${t('vendor.yesSend')}</button>
                </div>
            </section>
        </div>
    `;
}

// How long the vendor can undo a submission before it is really sent.
const UNDO_SECONDS = 10;

// Top-right pop-up: red tick, message, "Batalkan" button and a red bar that shrinks
// over UNDO_SECONDS. Calls onExpire() when the time runs out, or onUndo() if the
// button is pressed. Lives on <body> so it survives the page re-rendering.
function showUndoToast(message, { onUndo, onExpire }) {
    document.querySelector('.undo-toast')?.remove();
    const toast = document.createElement('div');
    toast.className = 'undo-toast';
    toast.setAttribute('role', 'status');
    toast.style.setProperty('--undo-duration', `${UNDO_SECONDS}s`);
    toast.innerHTML = `
        <div class="undo-toast-body">
            <svg class="undo-toast-icon" viewBox="0 0 24 24" width="26" height="26" aria-hidden="true">
                <circle cx="12" cy="12" r="10.5" fill="none" stroke="currentColor" stroke-width="2"/>
                <path d="M7 12.5l3.2 3.2L17 9" fill="none" stroke="currentColor" stroke-width="2.4"
                    stroke-linecap="round" stroke-linejoin="round"/>
            </svg>
            <div class="undo-toast-text">
                <strong>${escapeHtml(message)}</strong>
                <button class="undo-toast-button" type="button">${escapeHtml(t('vendor.undo'))}</button>
            </div>
        </div>
        <div class="undo-toast-bar" aria-hidden="true"></div>
    `;
    document.body.append(toast);
    requestAnimationFrame(() => toast.classList.add('is-visible'));

    let finished = false;
    const close = () => {
        toast.classList.remove('is-visible');
        setTimeout(() => toast.remove(), 300);
    };
    const timer = setTimeout(() => {
        if (finished) return;
        finished = true;
        close();
        onExpire();
    }, UNDO_SECONDS * 1000);
    toast.querySelector('.undo-toast-button').addEventListener('click', () => {
        if (finished) return;
        finished = true;
        clearTimeout(timer);
        close();
        onUndo();
    });
}

// Loads the vendor's invoices and wires the table + modal. Call after UserView() is in the page.
export function attachInvoiceModalListeners() {
    const tableBody = document.querySelector('.invoice-table-body');
    const statsBox = document.querySelector('.vendor-stats');
    statusFilter = '';   // every visit starts with all invoices showing
    const invoiceButton = document.querySelector('.invoice-button');
    const modalBackdrop = document.querySelector('.invoice-modal-backdrop');
    const modal = document.querySelector('.invoice-modal');
    const closeButton = document.querySelector('.invoice-modal-close');
    const cancelButton = document.querySelector('.invoice-cancel');
    const invoiceForm = document.querySelector('.invoice-form');
    const submitButton = document.querySelector('.invoice-submit');
    const resubmitStartButton = document.querySelector('.invoice-resubmit-start');
    const modalTitle = document.querySelector('#invoice-modal-title');
    const reviewNote = document.querySelector('.invoice-form-review');
    const formMessage = document.querySelector('.invoice-form-message');
    const progressWrap = document.querySelector('.invoice-progress-wrap');
    const confirmModal = document.querySelector('#invoice-confirmation-modal');

    if (!tableBody || !invoiceButton || !modalBackdrop || !modal || !closeButton || !cancelButton
        || !invoiceForm || !submitButton || !resubmitStartButton || !modalTitle || !reviewNote || !formMessage || !progressWrap || !confirmModal) {
        return;
    }

    let activeInvoice = null;
    let formMode = 'add';           // 'add' | 'view' | 'resubmit'
    let pendingSubmission = null;   // set while the undo countdown runs
    let confirmedBody = null;       // the form data waiting for "Ya, kirim"

    // Leaving the page during the countdown would lose the invoice, so ask first.
    window.addEventListener('beforeunload', (event) => {
        if (pendingSubmission) {
            event.preventDefault();
        }
    });

    function showMessage(text) {
        formMessage.textContent = text;
        formMessage.hidden = !text;
    }

    async function loadInvoices() {
        try {
            invoices = await apiRequest('/invoices');
            showInvoices();
            // Arrived from the inbox's "Lihat tagihan": open that invoice straight away.
            const openId = sessionStorage.getItem('pyk-open-invoice');
            if (openId) {
                sessionStorage.removeItem('pyk-open-invoice');
                const index = invoices.findIndex((invoice) => invoice.id === openId);
                tableBody.querySelector(`.table-action[data-invoice-index="${index}"]`)?.click();
            }
        } catch (error) {
            tableBody.innerHTML = `<tr><td colspan="7">${escapeHtml(t('common.loadFailed', { error: error.message }))}</td></tr>`;
        }
    }

    function showInvoices() {
        statsBox.innerHTML = renderStats();
        tableBody.innerHTML = renderRows();
    }

    statsBox.addEventListener('click', (event) => {
        const box = event.target.closest('.vendor-stat');
        if (!box) return;
        statusFilter = statusFilter === box.dataset.status ? '' : box.dataset.status;
        showInvoices();
        statsBox.querySelector(`.vendor-stat[data-status="${box.dataset.status}"]`)?.focus();
    });

    // Shows the current file (with a link to open it) next to each document input.
    // AP's ticks show as green ("Diterima") and crosses as red ("Ditolak") on each file.
    function showExistingFiles(invoiceDetail) {
        const documents = new Map((invoiceDetail?.documents ?? []).map((doc) => [doc.document_type, doc]));
        const checks = invoiceDetail?.ap_checks ?? {};
        FILE_FIELDS.forEach((file) => {
            const field = invoiceForm.elements[file.name].closest('.file-field');
            const doc = documents.get(file.type);
            const mark = doc ? checks[file.type] : undefined;
            const badge = field.querySelector('.file-mark');
            field.querySelector('.file-name')?.remove();
            field.classList.toggle('file-selected', Boolean(doc) && !mark);
            field.classList.toggle('mark-ok', mark === 'ok');
            field.classList.toggle('mark-bad', mark === 'bad');
            field.classList.remove('has-new-file');
            badge.hidden = !mark;
            badge.textContent = mark === 'ok' ? t('vendor.fileAccepted') : mark === 'bad' ? t('vendor.fileRejected') : '';
            if (invoiceDetail) {
                const fileName = document.createElement(doc ? 'a' : 'span');
                fileName.className = 'file-name';
                fileName.textContent = doc ? doc.original_name : t('vendor.noFile');
                if (doc) {
                    fileName.href = doc.url;
                    fileName.target = '_blank';
                    fileName.rel = 'noopener';
                }
                field.append(fileName);
            }
        });
    }

    // add: new invoice. view: read-only (a rejected one offers "Kirim Ulang").
    // resubmit: a new invoice made from a rejected one; files AP ticked are locked in,
    // crossed ones must be uploaded again, unchecked ones may be swapped.
    function setModalMode(mode) {
        formMode = mode;
        const isAddMode = mode === 'add';
        const isResubmitMode = mode === 'resubmit';
        const isReadOnly = mode === 'view';
        const checks = activeInvoice?.ap_checks ?? {};
        const hasFile = new Set((activeInvoice?.documents ?? []).map((doc) => doc.document_type));

        modalTitle.textContent = isAddMode
            ? t('vendor.modal.add')
            : isResubmitMode ? t('vendor.modal.resubmit') : t('vendor.modal.view');
        submitButton.hidden = isReadOnly;
        submitButton.textContent = isResubmitMode ? t('vendor.resubmit') : t('vendor.submit');
        cancelButton.textContent = isReadOnly ? t('common.close') : t('common.cancel');
        resubmitStartButton.hidden = !(isReadOnly && activeInvoice?.status === 'rejected' && !activeInvoice.resubmitted_as);

        invoiceForm.querySelectorAll('input, select').forEach((input) => {
            input.disabled = isReadOnly;
            if (input.type === 'file') {
                const file = FILE_FIELDS.find((f) => f.name === input.name);
                const mark = hasFile.has(file.type) ? checks[file.type] : undefined;
                if (isResubmitMode) {
                    input.disabled = mark === 'ok';
                    input.required = file.required && (mark === 'bad' || !hasFile.has(file.type));
                } else {
                    input.required = isAddMode && file.required;
                }
            }
        });
    }

    function setModalOpen(isOpen, mode = 'add') {
        document.body.classList.toggle('invoice-modal-open', isOpen);
        invoiceButton.setAttribute('aria-expanded', String(isOpen));
        modal.setAttribute('aria-hidden', String(!isOpen));
        modal.inert = !isOpen;
        showMessage('');

        if (isOpen) {
            setModalMode(mode);
            invoiceForm.querySelector('input:not([disabled]), select:not([disabled])')?.focus();
        } else {
            activeInvoice = null;
            invoiceButton.focus();
        }
    }

    // Branch dropdown: options come from the server. An older invoice whose branch is
    // not in the list still shows its own branch name as an extra option.
    const branchSelect = invoiceForm.elements['branch-name'];
    let branches = [];
    function setBranchOptions(current = '') {
        const names = current && !branches.includes(current) ? [...branches, current] : branches;
        branchSelect.innerHTML = `
            <option value="" disabled ${current ? '' : 'selected'}>${escapeHtml(t('vendor.chooseBranch'))}</option>
            ${names.map((name) => `<option value="${escapeHtml(name)}" ${name === current ? 'selected' : ''}>${escapeHtml(name)}</option>`).join('')}
        `;
    }
    apiRequest('/invoices/branches').then((list) => {
        branches = list;
        setBranchOptions(branchSelect.value);
    }).catch(() => {});

    // Total: add dots while typing (1000 -> 1.000) and keep the cursor in place.
    const priceInput = invoiceForm.elements.price;
    priceInput.addEventListener('input', () => {
        const caret = priceInput.selectionStart ?? priceInput.value.length;
        const digitsBeforeCaret = priceInput.value.slice(0, caret).replace(/[^\d,]/g, '').length;
        priceInput.value = formatAmount(priceInput.value);
        let position = 0;
        for (let seen = 0; position < priceInput.value.length && seen < digitsBeforeCaret; position += 1) {
            if (/[\d,]/.test(priceInput.value[position])) {
                seen += 1;
            }
        }
        priceInput.setSelectionRange(position, position);
    });

    // PO-2026-045 -> "2026-045" next to the "PO" label; INV-00123 -> "00123".
    function showNumbers(po, inv) {
        invoiceForm.elements['po-number'].value = String(po ?? '').replace(/^PO-/, '');
        invoiceForm.elements['invoice-number'].value = String(inv ?? '').replace(/^INV-/, '');
    }

    invoiceButton.addEventListener('click', () => {
        if (pendingSubmission) {
            return; // finish (or undo) the one being sent first
        }
        invoiceForm.reset();
        updateNoteWords();
        showNumbers('…', '…');
        apiRequest('/invoices/next-numbers')
            .then((next) => showNumbers(next.poNumber, next.invoiceNumber))
            .catch(() => showNumbers('', ''));
        setBranchOptions();
        reviewNote.hidden = true;
        progressWrap.hidden = true;
        showExistingFiles(null);
        setModalOpen(true, 'add');
    });
    closeButton.addEventListener('click', () => setModalOpen(false));
    cancelButton.addEventListener('click', () => setModalOpen(false));
    modalBackdrop.addEventListener('click', () => setModalOpen(false));

    tableBody.addEventListener('click', async (event) => {
        const viewButton = event.target.closest('.table-action');
        const invoice = invoices[Number(viewButton?.dataset.invoiceIndex)];
        if (!invoice || pendingSubmission || viewButton.classList.contains('is-loading')) {
            return;
        }

        // Dim the button and spin until the invoice has loaded.
        viewButton.classList.add('is-loading');
        viewButton.setAttribute('aria-busy', 'true');
        let detail;
        try {
            detail = await apiRequest(`/invoices/${encodeURIComponent(invoice.id)}`);
        } catch (error) {
            window.alert(error.message);
            return;
        } finally {
            viewButton.classList.remove('is-loading');
            viewButton.removeAttribute('aria-busy');
        }

        invoiceForm.reset();
        updateNoteWords();
        activeInvoice = detail;
        setBranchOptions(detail.branch_name);
        invoiceForm.elements.price.value = amountForForm(detail.amount);
        showNumbers(detail.po_number, detail.invoice_number);
        invoiceForm.elements['vendor-note'].value = detail.vendor_note ?? '';
        updateNoteWords();
        showExistingFiles(detail);

        progressWrap.innerHTML = renderProgress(detail.status);
        progressWrap.hidden = false;

        const reviewLines = [];
        if (detail.ap_note) {
            reviewLines.push(t('vendor.apNote', { note: detail.ap_note }));
        }
        if (detail.status === 'paid') {
            reviewLines.push(t('vendor.paidVia', { method: detail.payment_method, reference: detail.payment_reference }));
        }
        reviewNote.textContent = reviewLines.join(' · ');
        reviewNote.hidden = !reviewLines.length;

        if (detail.resubmitted_as) {
            reviewLines.push(t('vendor.resubmittedAs', { code: detail.resubmitted_as }));
            reviewNote.textContent = reviewLines.join(' · ');
            reviewNote.hidden = false;
        }
        setModalOpen(true, 'view');
    });

    // "Kirim Ulang" on a rejected invoice: the same form becomes a new invoice.
    resubmitStartButton.addEventListener('click', () => {
        if (!activeInvoice || activeInvoice.status !== 'rejected' || activeInvoice.resubmitted_as) {
            return;
        }
        progressWrap.hidden = true;
        reviewNote.textContent = t('vendor.resubmitHelp');
        reviewNote.hidden = false;
        setModalMode('resubmit');
        showMessage('');
        invoiceForm.querySelector('select:not([disabled]), input:not([disabled])')?.focus();
    });

    invoiceForm.addEventListener('submit', async (event) => {
        event.preventDefault();
        const isRevision = formMode === 'resubmit';
        if (formMode === 'view') {
            return;
        }
        if (!invoiceForm.reportValidity()) {
            return;
        }

        const body = new FormData();
        for (const [formName, apiName] of Object.entries(TEXT_FIELDS)) {
            const value = invoiceForm.elements[formName].value.trim();
            body.append(apiName, formName === 'price' ? amountForApi(value) : value);
        }
        for (const file of FILE_FIELDS) {
            const input = invoiceForm.elements[file.name];
            const chosen = input.files[0];
            if (!chosen || input.disabled) {
                continue;
            }
            if (!/\.(pdf|png|jpe?g)$/i.test(chosen.name)) {
                showMessage(t('common.badFileType', { name: chosen.name }));
                return;
            }
            if (chosen.size > 5 * 1024 * 1024) {
                showMessage(t('common.fileTooLarge', { name: chosen.name }));
                return;
            }
            body.append(file.apiField, chosen, chosen.name);
        }

        confirmedBody = body;
        confirmModal.querySelector('#invoice-confirmation-message').textContent = isRevision
            ? t('vendor.confirmRevision', { code: activeInvoice.invoice_code })
            : t('vendor.confirmMessage');
        confirmModal.hidden = false;
        confirmModal.querySelector('.payment-confirmation-cancel').focus();
    });

    function closeConfirmation() {
        confirmModal.hidden = true;
        confirmedBody = null;
        submitButton.focus();
    }

    // "Ya, kirim": close the form and start the undo countdown. Only when it runs out
    // is the invoice sent to the server. "Batalkan" reopens the form as it was.
    confirmModal.querySelector('.payment-confirmation-accept').addEventListener('click', () => {
        const body = confirmedBody;
        const invoice = activeInvoice;
        const mode = formMode;
        const isRevision = mode === 'resubmit';
        confirmModal.hidden = true;
        confirmedBody = null;

        pendingSubmission = { body, invoice };
        invoiceButton.disabled = true;
        setModalOpen(false);

        const reopenForm = (message = '') => {
            activeInvoice = invoice;
            setModalOpen(true, mode);
            if (isRevision) {
                reviewNote.textContent = t('vendor.resubmitHelp');
                reviewNote.hidden = false;
            }
            showMessage(message);
        };

        showUndoToast(t('vendor.submittedToast'), {
            onUndo: () => {
                pendingSubmission = null;
                invoiceButton.disabled = false;
                reopenForm();
            },
            onExpire: async () => {
                try {
                    await apiRequest(
                        isRevision ? `/invoices/${encodeURIComponent(invoice.id)}/resubmit` : '/invoices',
                        { method: 'POST', body }
                    );
                    pendingSubmission = null;
                    invoiceButton.disabled = false;
                    await loadInvoices();
                } catch (error) {
                    // Not sent: give the vendor their form back with the reason.
                    pendingSubmission = null;
                    invoiceButton.disabled = false;
                    reopenForm(error.message);
                }
            }
        });
    });

    confirmModal.querySelector('.payment-confirmation-cancel').addEventListener('click', closeConfirmation);
    confirmModal.addEventListener('click', (event) => {
        if (event.target === confirmModal) closeConfirmation();
    });

    // Word limit on the note: anything past 255 words is cut off as you type or paste.
    const noteInput = invoiceForm.elements['vendor-note'];
    const noteWords = invoiceForm.querySelector('.vendor-note-words');
    function updateNoteWords() {
        const words = noteInput.value.trim().split(/\s+/).filter(Boolean);
        if (words.length > NOTE_MAX_WORDS) {
            // Keep the text exactly as typed up to the end of word 255.
            const match = noteInput.value.match(new RegExp(`^\\s*(?:\\S+\\s+){${NOTE_MAX_WORDS - 1}}\\S+`));
            noteInput.value = match ? match[0] : words.slice(0, NOTE_MAX_WORDS).join(' ');
        }
        const count = Math.min(words.length, NOTE_MAX_WORDS);
        noteWords.textContent = t('vendor.noteWords', { count, max: NOTE_MAX_WORDS });
        noteWords.classList.toggle('is-full', count >= NOTE_MAX_WORDS);
    }
    noteInput.addEventListener('input', updateNoteWords);

    invoiceForm.querySelectorAll('input[type="file"]').forEach((fileInput) => {
        fileInput.addEventListener('change', () => {
            const field = fileInput.closest('.file-field');
            field?.classList.toggle('file-selected', fileInput.files.length > 0 && !field.classList.contains('mark-ok'));
            field?.classList.toggle('has-new-file', fileInput.files.length > 0);
        });
    });

    document.addEventListener('keydown', (event) => {
        if (event.key === 'Escape' && !confirmModal.hidden) {
            closeConfirmation();
            return;
        }
        if (event.key === 'Escape' && document.body.classList.contains('invoice-modal-open')) {
            setModalOpen(false);
        }
    });

    loadInvoices();
}
