let passwordResetToken = new URLSearchParams(window.location.hash.slice(1)).get("reset") || "";
if (passwordResetToken) history.replaceState(null, "", window.location.pathname);
const header = document.querySelector("[data-header]");
const navToggle = document.querySelector("[data-nav-toggle]");
const nav = document.querySelector("[data-nav]");
const authModal = document.querySelector("[data-auth-modal]");
const authTabs = document.querySelectorAll("[data-auth-tab]");
const authForms = document.querySelectorAll("[data-auth-form]");
const openAuthButtons = document.querySelectorAll("[data-open-auth]");
const closeAuthButtons = document.querySelectorAll("[data-close-auth]");
const signupMobileInput = document.querySelector("[data-signup-mobile]");
const yearNode = document.querySelector("[data-year]");

function updateHeader() {
  header.classList.toggle("scrolled", window.scrollY > 20);
}

function setAuthMode(mode) {
  const heading = document.querySelector('[data-auth-form="' + mode + '"] h2');
  if (heading) { heading.id = "auth-" + mode + "-title"; authModal.setAttribute("aria-labelledby", heading.id); }
  authTabs.forEach((tab) => {
    const active = tab.dataset.authTab === mode;
    tab.classList.toggle("active", active);
    tab.setAttribute("aria-selected", String(active));
    tab.tabIndex = active ? 0 : -1;
  });

  authForms.forEach((form) => {
    form.classList.toggle("active", form.dataset.authForm === mode);
    setResetPasswordFieldsVisible(form, true);
    const message = form.querySelector("[data-form-message]");
    if (message) {
      message.textContent = "";
      message.classList.remove("error");
    }
    removeResendButton(form);
  });
}

function openAuth(mode = "login") {
  setAuthMode(mode);
  authModal.hidden = false;
  document.body.classList.add("modal-open");
  const firstInput = authModal.querySelector(".auth-form.active input, .auth-form.active select");
  if (firstInput) {
    setTimeout(() => firstInput.focus(), 50);
  }
}

function closeAuth() {
  authModal.hidden = true;
  document.body.classList.remove("modal-open");
}

function closeNav() {
  header.classList.remove("menu-open");
  document.body.classList.remove("nav-open");
  navToggle.setAttribute("aria-expanded", "false");
}

function setFormMessage(form, message, isError = false) {
  const messageNode = form.querySelector("[data-form-message]");
  if (!messageNode) return;
  messageNode.textContent = message;
  messageNode.classList.toggle("error", isError);
}

function setResetPasswordFieldsVisible(form, visible) {
  if (!form || form.dataset.authForm !== "reset-password") return;
  form.querySelectorAll("[data-reset-password-field]").forEach((field) => {
    field.hidden = !visible;
    field.querySelectorAll("input").forEach((input) => {
      input.disabled = !visible;
      input.required = visible;
    });
  });
  const submit = form.querySelector("[data-reset-password-submit]");
  if (submit) {
    submit.hidden = !visible;
    submit.disabled = !visible;
  }
}

// Matches EMAIL_VERIFICATION_RESEND_COOLDOWN_MS on the server. The countdown
// here is only UX polish — the real limit is enforced server-side, since a
// client timer is trivially bypassed.
const RESEND_COOLDOWN_SECONDS = 30;
const RESEND_LABEL = "Resend verification email";

function removeResendButton(form) {
  const button = form.querySelector("[data-resend-verification]");
  if (!button) return;
  if (button.cooldownTimer) clearInterval(button.cooldownTimer);
  button.remove();
}

function startResendCooldown(button) {
  let remaining = RESEND_COOLDOWN_SECONDS;
  button.disabled = true;
  button.textContent = `${RESEND_LABEL} in ${remaining}s`;

  if (button.cooldownTimer) clearInterval(button.cooldownTimer);
  button.cooldownTimer = setInterval(() => {
    remaining -= 1;
    if (remaining <= 0) {
      clearInterval(button.cooldownTimer);
      button.cooldownTimer = null;
      button.disabled = false;
      button.textContent = RESEND_LABEL;
      return;
    }
    button.textContent = `${RESEND_LABEL} in ${remaining}s`;
  }, 1000);
}

function showResendButton(form, identifier, { startCooldown = false } = {}) {
  removeResendButton(form);
  const button = document.createElement("button");
  button.type = "button";
  button.className = "btn-link";
  button.dataset.resendVerification = "";
  button.textContent = RESEND_LABEL;

  button.addEventListener("click", async () => {
    if (button.disabled) return;
    button.disabled = true;
    button.textContent = "Sending...";
    try {
      const response = await fetch("/api/auth/resend-verification", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        credentials: "include",
        body: JSON.stringify({ email: identifier })
      });
      const data = await response.json();
      setFormMessage(form, data.message || "If an account matches, a verification email has been sent.");
      // Keep the button available for another try, behind the cooldown.
      startResendCooldown(button);
    } catch (error) {
      setFormMessage(form, "Could not resend the verification email. Try again later.", true);
      button.disabled = false;
      button.textContent = RESEND_LABEL;
    }
  });

  const messageNode = form.querySelector("[data-form-message]");
  messageNode.insertAdjacentElement("afterend", button);

  // Signup just sent an email, so the cooldown starts already running.
  if (startCooldown) startResendCooldown(button);

  return button;
}

function sanitizeSignupMobileInput(input) {
  input.value = input.value.replace(/\D/g, "").slice(0, 10);
  input.setCustomValidity("");
}

function normalizeAuthFormData(formData, isSignup) {
  const normalized = { ...formData };
  Object.keys(normalized).forEach((key) => {
    if (typeof normalized[key] !== "string" || /password/i.test(key)) return;
    normalized[key] = normalized[key].trim();
  });

  return normalized;
}

function validateSignupForm(form, formData) {
  const mobileInput = form.querySelector("[data-signup-mobile]");
  const mobileNumber = formData.mobile_number || "";

  if (!/^\d{10}$/.test(mobileNumber)) {
    if (mobileInput) {
      mobileInput.setCustomValidity("Enter a 10-digit mobile number using numbers only");
      mobileInput.reportValidity();
    }
    setFormMessage(form, "Enter a 10-digit mobile number using numbers only", true);
    return false;
  }

  if (mobileInput) mobileInput.setCustomValidity("");

  if (!/[A-Za-z]/.test(formData.password || "") || !/[0-9]/.test(formData.password || "")) {
    setFormMessage(form, "Password must include at least one letter and one number", true);
    return false;
  }

  if (formData.password !== formData.confirm_password) {
    setFormMessage(form, "Password and confirm password do not match", true);
    return false;
  }

  return true;
}

navToggle.addEventListener("click", () => {
  const isOpen = header.classList.toggle("menu-open");
  document.body.classList.toggle("nav-open", isOpen);
  navToggle.setAttribute("aria-expanded", String(isOpen));
});

nav.addEventListener("click", (event) => {
  if (event.target.matches("a, button")) {
    closeNav();
  }
});

document.addEventListener("click", (event) => {
  const menuIsOpen = header.classList.contains("menu-open");
  const clickedInsideNav = nav.contains(event.target);
  const clickedToggle = navToggle.contains(event.target);

  if (menuIsOpen && !clickedInsideNav && !clickedToggle) {
    closeNav();
  }
});

openAuthButtons.forEach((button) => {
  button.addEventListener("click", () => openAuth(button.dataset.openAuth));
});

closeAuthButtons.forEach((button) => {
  button.addEventListener("click", closeAuth);
});

authTabs.forEach((tab) => {
  tab.addEventListener("click", () => setAuthMode(tab.dataset.authTab));
  tab.addEventListener("keydown", event => {
    if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
    event.preventDefault();
    const target = event.key === "Home" ? authTabs[0] : event.key === "End" ? authTabs[authTabs.length - 1] : [...authTabs].find(item => item !== tab);
    setAuthMode(target.dataset.authTab); target.focus();
  });
});

if (signupMobileInput) {
  signupMobileInput.addEventListener("input", () => sanitizeSignupMobileInput(signupMobileInput));
}

authForms.forEach((form) => {
  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    const mode = form.dataset.authForm;
    const isSignup = mode === "signup";
    const isRecovery = ["forgot-password", "reset-password"].includes(mode);
    const originalLabel = form.querySelector("button[type=submit]").textContent;
    const submitButton = form.querySelector("button[type='submit']");
    const formData = normalizeAuthFormData(Object.fromEntries(new FormData(form).entries()), isSignup);

    if (mode === "reset-password") formData.token = passwordResetToken;
    setFormMessage(form, "");
    removeResendButton(form);

    if (isSignup && !validateSignupForm(form, formData)) {
      return;
    }

    submitButton.disabled = true;
    submitButton.textContent = isRecovery ? "Please wait..." : isSignup ? "Creating account..." : "Logging in...";

    try {
      const response = await fetch("/api/auth/" + mode, {
        method: "POST",
        headers: {
          "Content-Type": "application/json"
        },
        credentials: "include",
        body: JSON.stringify(formData)
      });

      const data = await response.json();
      if (!response.ok) {
        throw new Error(data.message || "Something went wrong");
      }

      if (isRecovery) {
        form.reset();
        if (mode === "reset-password") {
          passwordResetToken = "";
          setResetPasswordFieldsVisible(form, false);
          setFormMessage(form, "Password successfully changed.");
        } else {
          setFormMessage(form, data.message);
        }
      } else if (isSignup) {
        setFormMessage(form, data.message || "Account created. Check your email to verify your account.");
        // Surface the resend control straight away (already counting down),
        // so a user whose email never arrives doesn't have to fail a login
        // first to discover it.
        showResendButton(form, formData.email, { startCooldown: true });
        form.reset();
      } else {
        setFormMessage(form, data.message || "Success");
        try { localStorage.setItem("intercon_portal_session_changed", String(Date.now())); } catch {}
        // replace(), not href=, so the landing/login page isn't left in
        // history — pressing back from the portal won't land back here.
        window.location.replace("/customer");
      }
    } catch (error) {
      setFormMessage(form, error.message, true);
      if (/verify/i.test(error.message)) {
        showResendButton(form, isSignup ? formData.email : formData.login_id);
      }
    } finally {
      submitButton.disabled = false;
      submitButton.textContent = originalLabel;
    }
  });
});

// If a signed-in user lands back on "/" (typed URL, bookmark, or a
// back/forward-cache restore of a page rendered before login), send them
// straight to the portal instead of showing the logged-out landing page.
(function redirectIfAlreadyAuthenticated() {
  if (window.location.pathname !== "/" || passwordResetToken) return;

  async function checkAndRedirect() {
    try {
      const response = await fetch("/api/auth/session", { credentials: "include" });
      const data = await response.json().catch(() => ({}));
      if (data.authenticated) {
        window.location.replace("/customer");
      }
    } catch (error) {
      // Not authenticated (or offline) — stay on the landing page.
    }
  }

  checkAndRedirect();
  window.addEventListener("pageshow", (event) => {
    if (event.persisted) checkAndRedirect();
  });
})();

(function handleVerificationRedirect() {
  const params = new URLSearchParams(window.location.search);
  const loginForm = document.querySelector('[data-auth-form="login"]');
  if (!loginForm) return;

  if (params.has("verified")) {
    openAuth("login");
    setFormMessage(loginForm, "Email verified! You can now log in.");
  } else if (params.get("verify") === "invalid") {
    openAuth("login");
    setFormMessage(loginForm, "This verification link is invalid or has expired. Log in with your email to request a new one.", true);
  }
})();

document.addEventListener("keydown", (event) => {
  if (event.key === "Escape" && !authModal.hidden) {
    closeAuth();
  }
  if (event.key === "Escape" && header.classList.contains("menu-open")) {
    closeNav();
  }
});

window.addEventListener("scroll", updateHeader, { passive: true });
yearNode.textContent = new Date().getFullYear();
updateHeader();

/* ============================================================
   Premium interactions — scroll reveal + 3D tilt
   ============================================================ */
(function () {
  const reduceMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;

  // 3D tilt follows the pointer (skipped for reduced motion / touch).
  if (!reduceMotion && window.matchMedia("(pointer: fine)").matches) {
    document.querySelectorAll("[data-tilt]").forEach((el) => {
      el.addEventListener("mousemove", (event) => {
        const rect = el.getBoundingClientRect();
        const px = (event.clientX - rect.left) / rect.width - 0.5;
        const py = (event.clientY - rect.top) / rect.height - 0.5;
        el.style.setProperty("--ry", (px * 10).toFixed(2) + "deg");
        el.style.setProperty("--rx", (-py * 10).toFixed(2) + "deg");
      });
      el.addEventListener("mouseleave", () => {
        el.style.setProperty("--rx", "0deg");
        el.style.setProperty("--ry", "0deg");
      });
    });
  }

  if (reduceMotion) return;

  const revealSelector = [
    ".section-heading",
    ".channel-card",
    ".service-card",
    ".step-card",
    ".testimonial-card",
    ".price-card",
    ".stat",
    ".logos-row",
    ".hero-copy",
    ".showcase-copy",
    ".dashboard-preview",
    ".cta-inner",
    ".faq-list details"
  ].join(",");

  const revealEls = Array.from(document.querySelectorAll(revealSelector));
  revealEls.forEach((el) => el.classList.add("reveal"));

  // Stagger cards within each grid for a cascading entrance.
  document
    .querySelectorAll(".channels-grid, .service-grid, .steps-grid, .testimonial-grid, .pricing-grid, .stats-band")
    .forEach((grid) => {
      Array.from(grid.children).forEach((child, index) => {
        child.style.setProperty("--reveal-delay", index * 70 + "ms");
      });
    });

  if ("IntersectionObserver" in window) {
    const io = new IntersectionObserver(
      (entries) => {
        entries.forEach((entry) => {
          if (entry.isIntersecting) {
            entry.target.classList.add("in");
            io.unobserve(entry.target);
          }
        });
      },
      { threshold: 0.12, rootMargin: "0px 0px -6% 0px" }
    );
    revealEls.forEach((el) => io.observe(el));
  } else {
    revealEls.forEach((el) => el.classList.add("in"));
  }
})();

if (passwordResetToken) openAuth("reset-password");
