import { apiRequest } from '../../authService.js';
import { t } from '../../i18n.js';

let unreadListener = null;

function escapeHtml(value) {
    return String(value ?? '')
        .replaceAll('&', '&amp;')
        .replaceAll('<', '&lt;')
        .replaceAll('>', '&gt;')
        .replaceAll('"', '&quot;')
        .replaceAll("'", '&#039;');
}

// user: the logged-in user from the API (name, role and the change-password link).
// pages: the views this user may open (e.g. ['admin', 'user', ...]); listed under PAGES.
// activeView: the page currently shown, highlighted in the list.
// onNavigate(view): called with a page name, 'settings' or 'profile'.
// The sidebar slides in from the right and is closed until the menu button is pressed.
export function SidebarComponent({ user = null, pages = [], activeView = '', onNavigate = () => {} } = {}) {
    const displayName = user?.company?.name ?? user?.email ?? '';
    const displayRole = user?.role ? t(`role.${user.role}`) : '';
    const navButton = (view, label) => `
        <button class="nav-item" type="button" data-view="${view}"
            ${view === activeView ? 'aria-current="page"' : ''}>${label}</button>
    `;
    const html = `
        <div class="sidebar-backdrop" aria-hidden="true"></div>
        <aside class="sidebar" id="page-sidebar" aria-label="${t('nav.sidebar')}" aria-hidden="true" inert>
            <button class="sidebar-close" type="button" aria-label="${t('nav.closeSidebar')}">
                <svg aria-hidden="true" width="20" height="20" viewBox="0 0 24 24"><path d="M6 6l12 12M18 6L6 18" fill="none" stroke="currentColor" stroke-linecap="round" stroke-width="2.5"/></svg>
            </button>
            <div class="sidebar-brand">
                <img class="sidebar-logo" src="assets/payakumbuh-logo.png" alt="Payakumbuh">
                <p class="sidebar-title">${t('login.brand')}</p>
            </div>

            <div class="sidebar-user">
                <div class="sidebar-avatar" aria-hidden="true">
                    <svg viewBox="0 0 24 24" width="24" height="24"><circle cx="12" cy="8" r="4" fill="currentColor"/><path d="M4 21c0-4.4 3.6-7 8-7s8 2.6 8 7" fill="currentColor"/></svg>
                </div>
                <div class="sidebar-user-meta">
                    <span class="sidebar-user-name">${escapeHtml(displayName)}</span>
                    <span class="sidebar-user-role">${escapeHtml(displayRole)}</span>
                    <button class="sidebar-password-link" type="button">${t('nav.changePassword')}</button>
                </div>
            </div>

            <nav class="sidebar-nav">
                <div class="sidebar-section-label">${t('nav.pages')}</div>
                ${pages.map((page) => navButton(page, t(`nav.${page}`))).join('')}

                <div class="sidebar-section-label">${t('nav.other')}</div>
                ${navButton('profile', t('nav.profile'))}
                <button class="nav-item" type="button" data-view="inbox"
                    ${activeView === 'inbox' ? 'aria-current="page"' : ''}>
                    <span>${t('nav.inbox')}</span>
                    <span class="nav-badge" hidden></span>
                </button>
                ${navButton('settings', t('nav.settings'))}
            </nav>
        </aside>
    `;

    function attachListeners() {
        const sidebarToggle = document.querySelector(".sidebar-toggle");
        const sidebarBackdrop = document.querySelector(".sidebar-backdrop");
        const sidebar = document.querySelector(".sidebar");
        const passwordLink = document.querySelector(".sidebar-password-link");

        if (!sidebarToggle || !sidebarBackdrop || !sidebar || !passwordLink) {
            return;
        }

        function setSidebarOpen(isOpen) {
            document.body.classList.toggle("sidebar-open", isOpen);
            sidebarToggle.setAttribute("aria-expanded", String(isOpen));
            sidebarToggle.setAttribute("aria-label", isOpen ? t('nav.closeSidebar') : t('nav.openSidebar'));
            sidebar.setAttribute("aria-hidden", String(!isOpen));
            sidebar.inert = !isOpen;
        }

        // A fresh render always starts closed (the body class survives re-renders).
        setSidebarOpen(false);

        // Unread count next to "Kotak Masuk" (and a dot on the menu button). The inbox
        // page sends 'inbox:unread' when messages are read, so both stay current.
        const badge = sidebar.querySelector('.nav-badge');
        const showUnread = (count) => {
            badge.textContent = count > 99 ? '99+' : String(count);
            badge.hidden = !count;
            sidebarToggle.classList.toggle('has-unread', count > 0);
        };
        // Swap out the previous render's listener so they do not pile up.
        document.removeEventListener('inbox:unread', unreadListener);
        unreadListener = (event) => showUnread(event.detail);
        document.addEventListener('inbox:unread', unreadListener);
        apiRequest('/notifications/inbox').then((inbox) => showUnread(inbox.unread)).catch(() => {});

        sidebarToggle.addEventListener("click", () => {
            setSidebarOpen(sidebarToggle.getAttribute("aria-expanded") !== "true");
        });

        sidebarBackdrop.addEventListener("click", () => setSidebarOpen(false));
        sidebar.querySelector(".sidebar-close")?.addEventListener("click", () => {
            setSidebarOpen(false);
            sidebarToggle.focus();
        });
        // "Change password": open the profile page with its password form already showing.
        passwordLink.addEventListener("click", () => {
            setSidebarOpen(false);
            onNavigate('profile');
            const changePasswordButton = document.querySelector('.change-password-button');
            if (document.querySelector('.password-form')?.hidden) {
                changePasswordButton?.click();
            }
        });

        sidebar.querySelectorAll(".nav-item[data-view]").forEach((button) => {
            button.addEventListener("click", () => {
                setSidebarOpen(false);
                onNavigate(button.dataset.view);
            });
        });

        document.addEventListener("keydown", (event) => {
            if (event.key === "Escape") {
                setSidebarOpen(false);
            }
        });
    }

    return { html, attachListeners };
}
