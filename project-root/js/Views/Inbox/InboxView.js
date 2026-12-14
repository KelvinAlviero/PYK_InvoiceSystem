import { apiRequest } from '../../authService.js';
import { t } from '../../i18n.js';
import { dateTime, escapeHtml } from '../components/invoiceShared.js';

// Inbox ("Kotak Masuk") for every role.
// Vendors: one message per invoice event (Sesuai / Tidak Sesuai / Lunas). Clicking a
// message opens it (and marks it read); "Lihat tagihan" jumps to that invoice.
// AP Verification / Treasury / admin: empty for now; their messages come later
// (see inboxFor() in server/routes/notifications.js).

const KIND_ICON = {
    invoice_approved: 'approved',
    invoice_rejected: 'rejected',
    invoice_paid: 'paid'
};

// onOpenInvoice(invoiceId): called by "Lihat tagihan".
export function InboxView({ onOpenInvoice = () => {} } = {}) {
    const html = `
        <section class="inbox" aria-labelledby="inbox-title">
            <header class="inbox-header">
                <div>
                    <h1 id="inbox-title">${t('inbox.title')}</h1>
                    <p class="inbox-subtitle">${t('inbox.subtitle')}</p>
                </div>
                <button class="inbox-read-all" type="button" hidden>${t('inbox.markAllRead')}</button>
            </header>
            <div class="inbox-filters" role="tablist" aria-label="${t('inbox.filterLabel')}" hidden>
                <button type="button" role="tab" data-filter="all" aria-selected="true">${t('inbox.all')}</button>
                <button type="button" role="tab" data-filter="unread" aria-selected="false">${t('inbox.unread')}</button>
            </div>
            <ul class="inbox-list" aria-live="polite">
                <li class="inbox-empty">${t('common.loading')}</li>
            </ul>
        </section>
    `;

    function attachListeners() {
        const list = document.querySelector('.inbox-list');
        const readAllButton = document.querySelector('.inbox-read-all');
        const filters = document.querySelector('.inbox-filters');
        if (!list || !readAllButton || !filters) return;

        let messages = [];
        let filter = 'all';
        let openId = null;

        function updateUnreadBadge() {
            const unread = messages.filter((m) => !m.read_at).length;
            readAllButton.hidden = unread === 0;
            document.dispatchEvent(new CustomEvent('inbox:unread', { detail: unread }));
        }

        function render() {
            const shown = filter === 'unread' ? messages.filter((m) => !m.read_at) : messages;
            if (!shown.length) {
                list.innerHTML = `<li class="inbox-empty">${t(filter === 'unread' ? 'inbox.noUnread' : 'inbox.empty')}</li>`;
                return;
            }
            list.innerHTML = shown.map((message) => {
                const isOpen = message.id === openId;
                return `
                    <li class="inbox-item ${message.read_at ? '' : 'is-unread'} ${isOpen ? 'is-open' : ''}"
                        data-kind="${KIND_ICON[message.kind] ?? ''}">
                        <button class="inbox-item-head" type="button" data-id="${escapeHtml(message.id)}"
                            aria-expanded="${isOpen}">
                            <span class="inbox-item-dot" aria-hidden="true"></span>
                            <span class="inbox-item-main">
                                <span class="inbox-item-subject">${escapeHtml(message.subject)}</span>
                                <span class="inbox-item-meta">${escapeHtml(message.invoice_code)} · ${escapeHtml(dateTime(message.created_at))}</span>
                            </span>
                            ${message.read_at ? '' : `<span class="visually-hidden">${t('inbox.unreadLabel')}</span>`}
                        </button>
                        ${isOpen ? `
                            <div class="inbox-item-body">
                                <p>${escapeHtml(message.body)}</p>
                                <button class="inbox-open-invoice" type="button" data-invoice-id="${escapeHtml(message.invoice_id)}">
                                    ${t('inbox.openInvoice')}
                                </button>
                            </div>
                        ` : ''}
                    </li>
                `;
            }).join('');
        }

        list.addEventListener('click', async (event) => {
            const openInvoice = event.target.closest('.inbox-open-invoice');
            if (openInvoice) {
                onOpenInvoice(openInvoice.dataset.invoiceId);
                return;
            }
            const head = event.target.closest('.inbox-item-head');
            if (!head) return;
            const message = messages.find((m) => m.id === head.dataset.id);
            if (!message) return;
            openId = openId === message.id ? null : message.id;
            if (!message.read_at) {
                message.read_at = new Date().toISOString();
                updateUnreadBadge();
                apiRequest(`/notifications/${encodeURIComponent(message.id)}/read`, { method: 'POST' }).catch(() => {});
            }
            render();
        });

        filters.addEventListener('click', (event) => {
            const tab = event.target.closest('[data-filter]');
            if (!tab) return;
            filter = tab.dataset.filter;
            filters.querySelectorAll('[data-filter]').forEach((button) => {
                button.setAttribute('aria-selected', String(button === tab));
            });
            render();
        });

        readAllButton.addEventListener('click', async () => {
            readAllButton.disabled = true;
            try {
                await apiRequest('/notifications/read-all', { method: 'POST' });
                const now = new Date().toISOString();
                messages.forEach((m) => { m.read_at ??= now; });
                updateUnreadBadge();
                render();
            } finally {
                readAllButton.disabled = false;
            }
        });

        apiRequest('/notifications/inbox').then((inbox) => {
            if (!inbox.available) {
                // AP Verification / Treasury / admin: not switched on yet.
                list.innerHTML = `<li class="inbox-empty">${t('inbox.comingSoon')}</li>`;
                return;
            }
            messages = inbox.messages;
            filters.hidden = false;
            updateUnreadBadge();
            render();
        }).catch((error) => {
            list.innerHTML = `<li class="inbox-empty">${escapeHtml(t('common.loadFailed', { error: error.message }))}</li>`;
        });
    }

    return { html, attachListeners };
}
