import { t } from '../../i18n.js';

// isLogin: the login / registration version is taller (see login.css) and has no
// menu button, since there is no sidebar before logging in.
export function TopBarComponent({ isLogin = false } = {}) {
    return  `
        <header class="top-bar${isLogin ? ' top-bar--login' : ''}" aria-label="Top navigation">
            <img class="top-bar-image" src="assets/payakumbuh-logo.png" alt="Payakumbuh">

            ${isLogin ? '' : `<button
                class="sidebar-toggle"
                type="button"
                aria-label="${t('nav.openSidebar')}"
                aria-controls="page-sidebar"
                aria-expanded="false">

                <svg aria-hidden="true" width="24" height="24" viewBox="0 0 24 24">
                    <path d="M4 7h16M4 12h16M4 17h16"
                    fill="none"
                    stroke="currentColor"
                    stroke-linecap="round"
                    stroke-width="2"></path>
                </svg>
            </button>`}
        </header>
    `;
}
