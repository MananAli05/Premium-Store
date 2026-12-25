import type { User } from "@supabase/supabase-js";
import { formatDuration, getEffectiveStatus } from "../availability";
import { serverNow } from "../clock";
import { getSupabase } from "../supabase/client";
import { uploadScreenshot } from "../supabase/screenshots";
import { loadLatestConfig, loadOrderTruth, refreshData, saveNow, stepsStuck } from "../supabase/sync";
import { recordUploadProblem } from "../supabase/uploadProblems";
import type { AppState, Conversation, Customer, Message, Order, Stage, TicketKind } from "../types";
import { DEVICE_BLOCKED_MESSAGE, deviceBlocked, deviceBlockedOnServer } from "../deviceBlock";
import { validateName } from "../validation";
import { getOrderWork, hasWaitingReplies, isRefreshing, setOrderWork } from "./connection";
import { ADMIN_CANCEL_REASON, addMessage, botText, canStillPay, createOrderNumber, createTicketNumber, fillPlaceholders, findCustomerTitle, getActiveOrder, notifyAdmin, replyAsBot } from "./helpers";
import { customerMessages } from "./messageIndex";
import { applyRemoteChange, getState, updateState } from "./state";

const MINUTE = 60_000;

type AuthResult = { error: string | null };

function normalizeEmail(email: string) {
  return email.trim().toLowerCase();
}

export type EmailStatus = "new" | "registered";

export async function checkEmailStatus(email: string): Promise<EmailStatus | null> {
  const { data, error } = await getSupabase("customer").rpc("email_status", { check_email: normalizeEmail(email) });
  if (error) return null;
  return data as EmailStatus;
}

export async function findBlockReason(email: string) {
  const { data, error } = await getSupabase("customer").rpc("blocked_email_reason", { check_email: normalizeEmail(email) });
  return error ? null : (data as string | null);
}

export async function emailBlocksDevice(email: string) {
  const { data } = await getSupabase("customer").rpc("blocked_email_device", { check_email: normalizeEmail(email) });
  return data === true;
}

export async function signIn(email: string, pin: string): Promise<AuthResult> {
  const { error } = await getSupabase("customer").auth.signInWithPassword({ email: normalizeEmail(email), password: pin });
  if (error) return { error: "Wrong PIN. Try again or use Forgot PIN." };
  return { error: null };
}

async function isWhatsAppTaken(number: string) {
  const client = getSupabase("customer");
  const owner = await client.rpc("whatsapp_owner", { check_number: number });
  if (!owner.error) return { taken: Boolean(owner.data), owner: (owner.data as string | null) ?? null, checked: true, missing: false };

  const { data, error } = await client.rpc("whatsapp_taken", { check_number: number });
  if (error) return { taken: false, owner: null, checked: false, missing: error.code === "PGRST202" };
  return { taken: Boolean(data), owner: null, checked: true, missing: false };
}

function takenMessage(owner: string | null) {
  return owner ? `This number is already used by ${owner}. Please log in with that email.` : "This number is already used by another account.";
}

const WHATSAPP_UNCHECKED = "We couldn't check this number right now. Please try again.";

export async function signUp(email: string, pin: string, whatsapp: string): Promise<AuthResult> {
  if (deviceBlocked() || (await deviceBlockedOnServer())) return { error: DEVICE_BLOCKED_MESSAGE };
  const check = await isWhatsAppTaken(whatsapp);
  if (check.taken) return { error: takenMessage(check.owner) };
  if (!check.checked && !check.missing) return { error: WHATSAPP_UNCHECKED };

  const { data, error } = await getSupabase("customer").auth.signUp({
    email: normalizeEmail(email),
    password: pin,
    options: { data: check.checked ? { whatsapp } : {} },
  });
  if (error) {
    const message = error.message.toLowerCase();
    if (message.includes("already")) return { error: "This email already has an account. Go back and enter your PIN." };
    return { error: error.message };
  }
  if (!data.session) return { error: "Please confirm your email address, then log in." };
  return { error: null };
}

export async function saveWhatsApp(customerId: string, whatsapp: string): Promise<AuthResult> {
  const check = await isWhatsAppTaken(whatsapp);
  if (check.taken) return { error: takenMessage(check.owner) };
  if (!check.checked) return { error: WHATSAPP_UNCHECKED };

  const { error } = await getSupabase("customer").from("customers").update({ whatsapp }).eq("id", customerId);
  if (error?.code === "23505") return { error: takenMessage(null) };
  if (error) return { error: WHATSAPP_UNCHECKED };

  applyRemoteChange((state) => {
    const customer = state.customers.find((item) => item.id === customerId);
    if (customer) customer.whatsapp = whatsapp;
  });
  return { error: null };
}

const PIN_RESET_WAIT = 15 * MINUTE;
const PIN_RESETS_PER_DAY = 3;
const DAY = 24 * 60 * MINUTE;

function readResets(key: string): number[] {
  try {
    const saved = JSON.parse(localStorage.getItem(key) ?? "[]");
    return Array.isArray(saved) ? saved.filter((time) => typeof time === "number" && Date.now() - time < DAY) : [];
  } catch {
    return [];
  }
}

function saveResets(key: string, times: number[]) {
  try {
    localStorage.setItem(key, JSON.stringify(times));
  } catch {}
}

function waitText(ms: number) {
  const minutes = Math.ceil(ms / MINUTE);
  if (minutes < 60) return `${minutes} minute${minutes === 1 ? "" : "s"}`;
  const hours = Math.ceil(minutes / 60);
  return `${hours} hour${hours === 1 ? "" : "s"}`;
}

function resetLimitMessage(times: number[]) {
  if (times.length >= PIN_RESETS_PER_DAY) {
    return `You have used all ${PIN_RESETS_PER_DAY} reset emails for today. Please check your inbox and spam folder, or try again in ${waitText(times[0] + DAY - Date.now())}.`;
  }
  const last = times[times.length - 1];
  if (last && Date.now() - last < PIN_RESET_WAIT) {
    return `A reset link was already sent. Please check your inbox and spam folder, or try again in ${waitText(last + PIN_RESET_WAIT - Date.now())}.`;
  }
  return null;
}

export async function requestPinReset(email: string): Promise<AuthResult> {
  const address = normalizeEmail(email);
  const key = `pin-resets-${address}`;
  const times = readResets(key);
  const limit = resetLimitMessage(times);
  if (limit) return { error: limit };

  const { error } = await getSupabase("customer").auth.resetPasswordForEmail(address, {
    redirectTo: `${window.location.origin}/reset-pin`,
  });
  if (error?.status === 429) return { error: "A reset link was already sent. Please check your inbox and spam folder, or try again in 15 minutes." };
  if (error) return { error: "We couldn't send the reset email right now. Please try again in a few minutes." };
  saveResets(key, [...times, Date.now()]);
  return { error: null };
}

export async function updatePin(pin: string): Promise<AuthResult> {
  const { error } = await getSupabase("customer").auth.updateUser({ password: pin });
  if (error?.code === "same_password") return { error: "Your new PIN must be different from your current PIN. Please choose another one." };
  if (error) return { error: "This reset link has expired. Please request a new one." };
  return { error: null };
}

export async function signOut() {
  await getSupabase("customer").auth.signOut();
}

function startFromMenu(conversation: Conversation) {
  conversation.stage = "menu";
  conversation.planId = undefined;
  conversation.methodId = undefined;
}

function lastMessageText(state: AppState, customerId: string) {
  const messages = customerMessages(state, customerId);
  return messages.reduce<Message | undefined>((latest, message) => (!latest || message.createdAt > latest.createdAt ? message : latest), undefined)?.text;
}

export async function ensureCustomerProfile(user: User) {
  const state = getState();
  const hasProfile = state.customers.some((customer) => customer.id === user.id);
  if (hasProfile && state.conversations[user.id]) return;

  if (!hasProfile) {
    const now = serverNow();
    const whatsapp = typeof user.user_metadata?.whatsapp === "string" ? user.user_metadata.whatsapp : undefined;
    const addProfile = (draft: AppState) => {
      draft.customers.push({ id: user.id, email: user.email ?? "", createdAt: now, lastSeenAt: now, blocked: false, cancelCount: 0, whatsapp });
    };
    if (await saveNow(addProfile)) updateState(addProfile);
  }
  refreshData();
}

export function openChat(customerId: string) {
  const customer = getState().customers.find((item) => item.id === customerId);
  if (customer && wasAwayTooLong(serverNow() - customer.lastSeenAt)) {
    welcomeBack(customerId);
  } else {
    recordActivity(customerId);
  }
}

const WELCOME_BACK_AFTER = 6 * 60 * MINUTE;

export function wasAwayTooLong(awayFor: number) {
  return awayFor > WELCOME_BACK_AFTER;
}

export function welcomeBack(customerId: string) {
  updateState((state) => {
    const conversation = state.conversations[customerId];
    if (!conversation || conversation.stage === "awaiting_payment") return;
    startFromMenu(conversation);
    const text = botText(state, "welcomeBack");
    if (lastMessageText(state, customerId) !== text) addMessage(state, customerId, "bot", text);
  });
  recordActivity(customerId);
}

export function recordActivity(customerId: string) {
  updateState((state) => {
    const customer = state.customers.find((item) => item.id === customerId);
    if (customer) customer.lastSeenAt = serverNow();
  });
  markMessagesDelivered(customerId);
}

export function markMessagesDelivered(customerId: string) {
  const hasUndelivered = getState().messages.some((message) => message.customerId === customerId && message.sender !== "customer" && !message.deliveredAt);
  if (!hasUndelivered) return;

  updateState((state) => {
    const now = serverNow();
    for (const message of state.messages) {
      if (message.customerId === customerId && message.sender !== "customer" && !message.deliveredAt) {
        message.deliveredAt = now;
      }
    }
  });
}

export function markMessagesSeen(customerId: string) {
  const hasUnseen = getState().messages.some((message) => message.customerId === customerId && message.sender !== "customer" && !message.seenAt);
  if (!hasUnseen) return;

  updateState((state) => {
    const now = serverNow();
    for (const message of state.messages) {
      if (message.customerId === customerId && message.sender !== "customer" && !message.seenAt) {
        message.deliveredAt = message.deliveredAt ?? now;
        message.seenAt = now;
      }
    }
  });
}

export type MenuOption = "buy" | "support";

export const menuLabels: Record<MenuOption, string> = {
  buy: "Buy a Subscription",
  support: "Customer Support",
};

export type OrderPause = { until: number; reason: "cancels" | "payment_issue" };

export function findOrderPause(customer: Customer | undefined, now = serverNow()): OrderPause | null {
  if (!customer) return null;
  const pauses: OrderPause[] = [];
  if (customer.cancelCooldownUntil && customer.cancelCooldownUntil > now) pauses.push({ until: customer.cancelCooldownUntil, reason: "cancels" });
  if (customer.paymentBlockedUntil && customer.paymentBlockedUntil > now) pauses.push({ until: customer.paymentBlockedUntil, reason: "payment_issue" });
  return pauses.sort((a, b) => b.until - a.until)[0] ?? null;
}

export type MenuLock = { reason: "pending" | "rejected" | "issue" | "closed" | "paused"; title: string; message: string };
export type LockTarget = MenuOption | "other_issues";

// Both menu buttons stay closed while the admin still has to act on this customer's payment or support request.
// While the store is closed only buying and new support requests close; common questions stay open.
// The texts come from Settings.
export function findMenuLock(state: AppState, customerId: string, target: LockTarget, now = serverNow()): MenuLock | null {
  const texts = state.settings.menuLock;
  const order = state.orders.find((item) => item.customerId === customerId && (item.status === "pending_review" || item.status === "rejected"));
  if (order?.status === "pending_review") return { reason: "pending", title: texts.pendingTitle, message: texts.pending };
  if (order?.status === "rejected") return { reason: "rejected", title: texts.rejectedTitle, message: texts.rejected };
  if (findOpenTicket(state, customerId)) return { reason: "issue", title: texts.issueTitle, message: texts.issue };

  // After several cancelled orders, new support requests wait for the same timer as new orders.
  const pause = findOrderPause(state.customers.find((customer) => customer.id === customerId), now);
  if (target === "other_issues" && pause?.reason === "cancels") {
    const timeLeft = formatDuration(Math.ceil((pause.until - now) / MINUTE));
    return { reason: "paused", title: "Requests paused", message: `New orders and support requests are paused after several cancelled orders. Please try again in ${timeLeft}.` };
  }
  if (target === "buy" && pause) {
    const timeLeft = formatDuration(Math.ceil((pause.until - now) / MINUTE));
    return { reason: "paused", title: "Orders paused", message: botText(state, "ordersPaused", { time_left: timeLeft }) };
  }

  const status = getEffectiveStatus(state.settings, now);
  if (target === "support" || (status !== "offline" && status !== "away_closed")) return null;
  const message = target === "buy" ? state.settings.statusMessages[status] : state.settings.supportClosedMessages[status];
  return { reason: "closed", title: texts.closedTitle, message: fillPlaceholders(message, state) };
}

function startBuying(state: AppState, customerId: string) {
  const conversation = state.conversations[customerId];
  const customer = state.customers.find((item) => item.id === customerId);
  const now = serverNow();

  const openOrder = getActiveOrder(state, customerId);
  if (openOrder && canStillPay(openOrder)) {
    addMessage(state, customerId, "bot", botText(state, "openOrderExists", { order_id: openOrder.id }));
    conversation.stage = "awaiting_payment";
    return;
  }

  const closingOrder = state.orders.find((order) => order.customerId === customerId && order.status === "awaiting_payment");
  if (closingOrder) {
    conversation.activeOrderId = closingOrder.id;
    conversation.stage = "awaiting_payment";
    return;
  }

  const pendingOrder = state.orders.find((order) => order.customerId === customerId && (order.status === "pending_review" || order.status === "rejected"));
  if (pendingOrder) {
    // Shown as a notice under the chat (like an open support request), not as a chat message.
    if (pendingOrder.status === "rejected") {
      conversation.stage = "rejected";
    } else {
      conversation.activeOrderId = pendingOrder.id;
      conversation.stage = "awaiting_payment";
    }
    return;
  }

  const pause = findOrderPause(customer, now);
  if (pause) {
    const minutesLeft = Math.ceil((pause.until - now) / MINUTE);
    addMessage(state, customerId, "bot", botText(state, "ordersPaused", { time_left: formatDuration(minutesLeft) }));
    conversation.stage = "menu";
    return;
  }

  const status = getEffectiveStatus(state.settings);
  if (status === "offline" || status === "away_closed") {
    addMessage(state, customerId, "bot", fillPlaceholders(state.settings.statusMessages[status], state));
    conversation.stage = "menu";
    return;
  }

  addMessage(state, customerId, "bot", botText(state, "choosePlan"));
  conversation.stage = "choose_plan";
}

// A second tap while the bot is still answering the first one is ignored (no double orders or messages),
// also while that answer is waiting for the connection.
const checkingOrders = new Set<string>();

function botIsReplying(customerId: string) {
  return checkingOrders.has(customerId) || Boolean(getOrderWork()) || isRefreshing() || stepsStuck() || Boolean(getState().conversations[customerId]?.typing) || hasWaitingReplies();
}

function knowsOpenOrder(state: AppState, customerId: string) {
  return state.orders.some((order) => order.customerId === customerId && (order.status === "pending_review" || order.status === "rejected" || (order.status === "awaiting_payment" && canStillPay(order))));
}

const ORDER_CHECK_RETRY_MS = 3000;

async function readOrders(customerId: string, keepTrying: boolean) {
  for (;;) {
    const loaded = await loadOrderTruth(customerId).catch(() => false);
    if (loaded !== false || !keepTrying) return loaded === true;
    await new Promise((resolve) => setTimeout(resolve, ORDER_CHECK_RETRY_MS));
  }
}

export function refreshOrders(customerId: string) {
  return readOrders(customerId, false);
}

async function whileOrderWork<T>(text: string, work: () => Promise<T>) {
  setOrderWork(text);
  try {
    return await work();
  } finally {
    setOrderWork(null);
  }
}

async function checkWithServer(customerId: string, option: MenuOption) {
  checkingOrders.add(customerId);
  const [, ordersRead] = await Promise.all([loadLatestConfig().catch(() => {}), option !== "buy" || readOrders(customerId, false)]);
  checkingOrders.delete(customerId);
  return ordersRead;
}

const ORDERS_NOT_CHECKED = "We couldn't check your orders. Please check your internet and try again.";

export async function chooseMenuOption(customerId: string, option: MenuOption) {
  if (botIsReplying(customerId) || findMenuLock(getState(), customerId, option)) return;
  updateState((state) => {
    addMessage(state, customerId, "customer", menuLabels[option]);
  });
  if (!(await checkWithServer(customerId, option))) {
    replyAsBot(customerId, (state) => addMessage(state, customerId, "bot", ORDERS_NOT_CHECKED));
    return;
  }
  const lock = findMenuLock(getState(), customerId, option);
  if (lock) {
    replyAsBot(customerId, (state) => addMessage(state, customerId, "bot", lock.message));
    return;
  }

  replyAsBot(customerId, (state) => {
    if (option === "buy") {
      startBuying(state, customerId);
      return;
    }
    addMessage(state, customerId, "bot", botText(state, "supportIntro"));
    state.conversations[customerId].stage = "support";
  });
}

export function choosePlan(customerId: string, planId: string) {
  if (botIsReplying(customerId) || getState().conversations[customerId]?.stage !== "choose_plan") return;
  const plan = getState().plans.find((item) => item.id === planId);
  if (!plan) return;

  updateState((state) => {
    addMessage(state, customerId, "customer", `${plan.name}, Rs ${plan.price.toLocaleString()}`);
    state.conversations[customerId].planId = planId;
  });

  replyAsBot(customerId, (state) => {
    addMessage(state, customerId, "bot", botText(state, "chooseMethod"));
    state.conversations[customerId].stage = "choose_method";
  });
}

export function chooseMethod(customerId: string, methodId: string) {
  if (botIsReplying(customerId) || getState().conversations[customerId]?.stage !== "choose_method") return;
  const method = getState().methods.find((item) => item.id === methodId);
  if (!method) return;

  updateState((state) => {
    addMessage(state, customerId, "customer", method.name);
    state.conversations[customerId].methodId = methodId;
  });

  replyAsBot(customerId, (state) => {
    const terms = state.settings.terms.map((term) => "• " + fillPlaceholders(term, state)).join("\n");
    addMessage(state, customerId, "bot", `${botText(state, "termsIntro")}\n${terms}`);
    state.conversations[customerId].stage = "terms";
  });
}

export function showHowItWorks(customerId: string) {
  if (botIsReplying(customerId)) return;
  updateState((state) => {
    addMessage(state, customerId, "customer", "How does it work?");
  });

  replyAsBot(customerId, (state) => {
    addMessage(state, customerId, "bot", fillPlaceholders(state.settings.howItWorks, state));
  });
}

const ORDERS_CLOSED = "Orders are closed right now";
const WHATSAPP_NEEDED = "WhatsApp number needed";
const CREATING_ORDER = "Creating your order…";
const CANCELLING_ORDER = "Cancelling your order…";
const ORDER_NOT_CREATED ="We couldn't create your order. Please check your internet and tap Create order again.";

function newOrder(state: AppState, customerId: string): Order | null {
  const conversation = state.conversations[customerId];
  const plan = state.plans.find((item) => item.id === conversation.planId);
  const method = state.methods.find((item) => item.id === conversation.methodId);
  if (!plan || !method) return null;

  const now = serverNow();
  return {
    id: createOrderNumber(),
    customerId,
    planId: plan.id,
    planName: plan.name,
    amount: plan.price,
    methodName: method.name,
    bank: { ...state.settings.bank, iban: method.showIban && state.settings.bank.iban ? state.settings.bank.iban : undefined },
    paymentSteps: method.steps,
    status: "awaiting_payment",
    codeUnused: false,
    createdAt: now,
    expiresAt: now + state.settings.timers.orderMinutes * MINUTE,
  };
}

function storeClosed(state: AppState) {
  const status = getEffectiveStatus(state.settings);
  return status === "offline" || status === "away_closed" ? status : null;
}

function tellOrdersClosed(customerId: string, status: "offline" | "away_closed") {
  replyAsBot(customerId, (state) => {
    addMessage(state, customerId, "bot", fillPlaceholders(state.settings.statusMessages[status], state));
    startFromMenu(state.conversations[customerId]);
  });
}

export async function createOrder(customerId: string) {
  if (botIsReplying(customerId) || getState().conversations[customerId]?.stage !== "terms") return;

  updateState((state) => {
    addMessage(state, customerId, "customer", "Create order");
  });

  const closed = storeClosed(getState());
  const order = newOrder(getState(), customerId);
  if (closed || !order) {
    if (closed) tellOrdersClosed(customerId, closed);
    return;
  }

  const refusal = await whileOrderWork(CREATING_ORDER, async () => {
    const refusal = await saveNow((state) => {
      state.orders.unshift(order);
      state.conversations[customerId].activeOrderId = order.id;
      state.conversations[customerId].stage = "awaiting_payment";
      addMessage(state, customerId, "bot", botText(state, "orderCreated", { order_id: order.id, plan: order.planName }), { kind: "payment", orderId: order.id });
    });
    if (refusal) await readOrders(customerId, true);
    return refusal;
  });

  if (!refusal || knowsOpenOrder(getState(), customerId) || refusal.includes(WHATSAPP_NEEDED)) return;
  if (refusal.includes(ORDERS_CLOSED)) {
    tellOrdersClosed(customerId, "offline");
    return;
  }
  replyAsBot(customerId, (state) => addMessage(state, customerId, "bot", ORDER_NOT_CREATED));
}

const ORDER_NOT_CANCELLED = "We couldn't cancel your order. Please check your internet and try again.";

const NO_ORDER_TO_CANCEL = "There is no open order to cancel.";
const ORDER_ALREADY_CLOSED: Partial<Record<Order["status"], string>> = {
  pending_review: "Your payment proof is already with our team, so this order can't be cancelled now.",
  rejected: "Our team is already checking this order, so it can't be cancelled now. Please see the messages above.",
  completed: "This order is already completed. Your code is in the chat above.",
  expired: "This order already closed because the payment time ran out.",
};

function cancelReply(state: AppState, customerId: string, orderId: string | undefined, refusal: string | null) {
  const order = state.orders.find((item) => item.id === orderId);
  if (!order) return NO_ORDER_TO_CANCEL;
  const status = order.status === "awaiting_payment" && !canStillPay(order) ? "expired" : order.status;
  if (refusal && status !== "cancelled") return ORDER_ALREADY_CLOSED[status] ?? ORDER_NOT_CANCELLED;
  const pausedUntil = state.customers.find((item) => item.id === customerId)?.cancelCooldownUntil ?? 0;
  const now = serverNow();
  if (pausedUntil <= now) return botText(state, "orderCancelled");
  return botText(state, "ordersPausedAfterCancels", { time_left: formatDuration(Math.ceil((pausedUntil - now) / MINUTE)) });
}

function cancelChange(customerId: string, orderId: string | undefined) {
  return (state: AppState) => {
    const now = serverNow();
    const order = state.orders.find((item) => item.id === orderId);
    state.conversations[customerId].stage = "menu";
    state.conversations[customerId].activeOrderId = undefined;
    if (!order || !canStillPay(order)) return;
    order.status = "cancelled";
    order.reviewedAt = now;

    const customer = state.customers.find((item) => item.id === customerId);
    if (!customer) return;
    const windowStart = now - state.settings.timers.cancelWindowMinutes * MINUTE;
    const recentCancels = state.orders.filter((item) => item.customerId === customerId && item.status === "cancelled" && item.rejectReason !== ADMIN_CANCEL_REASON && (item.reviewedAt ?? 0) >= windowStart).length;
    if (recentCancels >= state.settings.limits.cancelsBeforeCooldown) {
      customer.cancelCooldownUntil = now + state.settings.timers.cancelCooldownMinutes * MINUTE;
    }
  };
}

export async function cancelOrder(customerId: string) {
  if (botIsReplying(customerId)) return;
  const orderId = getActiveOrder(getState(), customerId)?.id;

  updateState((state) => {
    addMessage(state, customerId, "customer", "I don't want to continue this order");
  });

  const refusal = await whileOrderWork(CANCELLING_ORDER, async () => {
    if (!(await readOrders(customerId, false))) return ORDER_NOT_CANCELLED;
    const shown = getState().orders.find((item) => item.id === orderId);
    if (!shown || !canStillPay(shown)) return NO_ORDER_TO_CANCEL;
    const refusal = await saveNow((state) => {
      cancelChange(customerId, orderId)(state);
      addMessage(state, customerId, "bot", cancelReply(state, customerId, orderId, null));
    });
    if (refusal) await readOrders(customerId, true);
    return refusal;
  });

  if (refusal === null) return;
  replyAsBot(customerId, (state) => addMessage(state, customerId, "bot", cancelReply(state, customerId, orderId, refusal)));
}

const ORDER_TIME_ENDED = "Your payment time ended, so this order was closed. Please create a new order.";
const PROOF_REFUSALS: Record<string, string> = {
  "This order has expired": ORDER_TIME_ENDED,
  "This order can no longer be changed": "This order is already closed, so your proof was not saved. Please check the chat.",
};

const PROOF_NOT_SAVED = "Your proof could not be saved. Please check your internet and try again.";
const NO_OPEN_ORDER = "No open order found.";

function proofClosedReply(order: Order | undefined) {
  if (!order) return NO_OPEN_ORDER;
  if (order.status === "pending_review") return null;
  if (order.status === "completed") return ORDER_ALREADY_CLOSED.completed!;
  if (order.status === "cancelled") return "This order was cancelled, so your proof was not saved. Please create a new order.";
  return ORDER_TIME_ENDED;
}

export const UPLOAD_FAILED = "Could not upload the screenshot. Please check your internet and try again.";

export async function submitPaymentProof(customerId: string, screenshot: string, senderName: string): Promise<string | null> {
  const orderId = getActiveOrder(getState(), customerId)?.id;
  if (!orderId) return NO_OPEN_ORDER;

  const name = senderName.trim();
  const nameProblem = validateName(name, "Sender account name");
  if (nameProblem) return nameProblem;

  if (!(await readOrders(customerId, false))) return PROOF_NOT_SAVED;
  const order = getState().orders.find((item) => item.id === orderId);
  if (!order || !canStillPay(order)) {
    recordUploadProblem(`Order ${orderId} closed before submit`);
    return proofClosedReply(order);
  }

  let screenshotPath: string;
  try {
    screenshotPath = await uploadScreenshot(customerId, screenshot);
  } catch (problem) {
    recordUploadProblem(`Upload failed: ${problem instanceof Error ? problem.message : problem} (${Math.round(screenshot.length / 1024)} KB)`);
    return UPLOAD_FAILED;
  }

  const refusal = await saveNow((state) => {
    const current = state.orders.find((item) => item.id === order.id);
    if (current) {
      current.status = "pending_review";
      current.screenshot = screenshotPath;
      current.senderName = name;
      current.submittedAt = serverNow();
      current.rejectReason = undefined;
    }

    const customer = state.customers.find((item) => item.id === customerId);
    if (customer) customer.cancelCount = 0;

    addMessage(state, customerId, "customer", "Payment proof submitted", { kind: "proof", orderId: order.id });
    state.conversations[customerId].unreadByAdmin += 1;
    notifyAdmin(state, {
      kind: "payment",
      title: "Payment submitted",
      body: `${findCustomerTitle(state, customerId)} · ${order.planName} · Rs ${order.amount.toLocaleString()}`,
      customerId,
    });

    const status = getEffectiveStatus(state.settings);
    const reply = status === "active" ? state.settings.statusMessages.active : state.settings.statusMessages.away;
    addMessage(state, customerId, "bot", fillPlaceholders(reply, state));
    state.conversations[customerId].stage = "menu";
  });

  if (!refusal) return null;
  await readOrders(customerId, true);
  const saved = getState().orders.find((item) => item.id === order.id);
  if (saved?.status === "pending_review") return null;
  recordUploadProblem(`Order ${order.id} not saved: ${refusal}`);
  return saved && !canStillPay(saved) ? proofClosedReply(saved) : (PROOF_REFUSALS[refusal] ?? PROOF_NOT_SAVED);
}

const SCREENSHOT_NOT_SENT = "Your screenshot could not be sent. Please try again, or remove it and send without it.";
const NOT_SENT = "Your message could not be sent. Please check your internet and try again.";

async function uploadOptional(customerId: string, screenshot?: string) {
  if (!screenshot) return { path: undefined };
  try {
    return { path: await uploadScreenshot(customerId, screenshot) };
  } catch (problem) {
    recordUploadProblem(`Optional upload failed: ${problem instanceof Error ? problem.message : problem} (${Math.round(screenshot.length / 1024)} KB)`);
    return null;
  }
}

export const OTHER_ISSUES_LABEL = "Other issues";

export function chooseOtherIssue(customerId: string) {
  if (botIsReplying(customerId) || findMenuLock(getState(), customerId, "other_issues")) return;
  updateState((state) => {
    addMessage(state, customerId, "customer", OTHER_ISSUES_LABEL);
  });

  replyAsBot(customerId, (state) => {
    if (blockSupport(state, customerId)) return;

    const status = getEffectiveStatus(state.settings);
    if (status === "away_closed" || status === "offline") {
      addMessage(state, customerId, "bot", fillPlaceholders(state.settings.supportClosedMessages[status], state));
      state.conversations[customerId].stage = "support";
      return;
    }

    addMessage(state, customerId, "bot", botText(state, "describeIssue"));
    state.conversations[customerId].stage = "support_other";
  });
}

function blockSupport(state: AppState, customerId: string) {
  const conversation = state.conversations[customerId];
  const openTicket = findOpenTicket(state, customerId);

  if (openTicket) {
    // The notice under the chat says a request is already open; nothing is added to the chat.
    conversation.stage = issueStage(state, customerId);
    return true;
  }
  return false;
}

function issueStage(state: AppState, customerId: string): Stage {
  const messages = state.messages.filter((message) => message.customerId === customerId);
  const lastAdmin = messages.filter((message) => message.sender === "admin").at(-1)?.createdAt ?? 0;
  const lastCustomer = messages.filter((message) => message.sender === "customer").at(-1)?.createdAt ?? 0;
  return lastAdmin > lastCustomer ? "agent_replied" : "waiting_agent";
}

export async function submitSupportIssue(customerId: string, description: string, screenshot?: string): Promise<string | null> {
  await loadLatestConfig().catch(() => {});
  const status = getEffectiveStatus(getState().settings);
  if (status === "offline" || status === "away_closed") {
    updateState((state) => {
      addMessage(state, customerId, "bot", fillPlaceholders(state.settings.supportClosedMessages[status], state));
      state.conversations[customerId].stage = "support";
    });
    return null;
  }

  const upload = await uploadOptional(customerId, screenshot);
  if (!upload) return SCREENSHOT_NOT_SENT;
  const screenshotPath = upload.path;
  const ticketId = createTicketNumber();

  const refusal = await saveNow((state) => {
    addMessage(state, customerId, "customer", description);
    if (screenshotPath) addMessage(state, customerId, "customer", "Screenshot", { kind: "image", image: screenshotPath });

    state.tickets.unshift({ id: ticketId, customerId, kind: "support", message: description, screenshot: screenshotPath, status: "open", createdAt: serverNow() });
    state.conversations[customerId].unreadByAdmin += 1;
    notifyAdmin(state, { kind: "support", title: "New support issue", body: `${findCustomerTitle(state, customerId)} · ${description.slice(0, 70)}`, customerId });

    const sentWhileAway = getEffectiveStatus(state.settings) === "away";
    const reply = sentWhileAway ? state.settings.supportMessages.away : state.settings.supportMessages.active;
    addMessage(state, customerId, "bot", fillPlaceholders(reply, state).replaceAll("{ticket_id}", ticketId));
    state.conversations[customerId].stage = "waiting_agent";
  });
  return refusal ? NOT_SENT : null;
}

export async function sendIssueFollowUp(customerId: string, text: string, screenshot?: string): Promise<string | null> {
  const upload = await uploadOptional(customerId, screenshot);
  if (!upload) return SCREENSHOT_NOT_SENT;
  const screenshotPath = upload.path;

  const refusal = await saveNow((state) => {
    addMessage(state, customerId, "customer", text);
    if (screenshotPath) addMessage(state, customerId, "customer", "Screenshot", { kind: "image", image: screenshotPath });
    const conversation = state.conversations[customerId];
    conversation.unreadByAdmin += 1;
    conversation.stage = "waiting_agent";
  });
  return refusal ? NOT_SENT : null;
}

// App issues ("support") and payment issues are separate: each kind has its own open request.
export function findOpenTicket(state: AppState, customerId: string, kind: TicketKind = "support") {
  return state.tickets.find((ticket) => ticket.customerId === customerId && ticket.kind === kind && ticket.status === "open");
}

export function continueIssue(customerId: string) {
  updateState((state) => {
    addMessage(state, customerId, "customer", state.settings.support.stillFacingLabel);
    state.conversations[customerId].stage = "live";
  });
}

export function confirmIssueResolved(customerId: string) {
  updateState((state) => {
    addMessage(state, customerId, "customer", state.settings.support.resolvedLabel);
    for (const ticket of state.tickets) {
      if (ticket.customerId === customerId && ticket.kind === "support" && ticket.status === "open") ticket.status = "resolved";
    }
  });

  replyAsBot(customerId, (state) => {
    addMessage(state, customerId, "bot", botText(state, "issueResolvedByCustomer"));
    state.conversations[customerId].stage = "menu";
  });
}

const previousStep: Partial<Record<Stage, { stage: Stage; prompt: string }>> = {
  choose_method: { stage: "choose_plan", prompt: "No problem. Choose your plan again." },
  terms: { stage: "choose_method", prompt: "No problem. How would you like to pay?" },
  support_other: { stage: "support", prompt: "No problem. Pick a question below, or choose Other issues." },
};

export function goBack(customerId: string) {
  if (botIsReplying(customerId)) return;
  const conversation = getState().conversations[customerId];
  const step = conversation ? previousStep[conversation.stage] : undefined;
  if (!step) {
    backToMenu(customerId);
    return;
  }

  updateState((state) => {
    addMessage(state, customerId, "customer", "Back");
  });

  replyAsBot(customerId, (state) => {
    addMessage(state, customerId, "bot", step.prompt);
    state.conversations[customerId].stage = step.stage;
  });
}

export function backToMenu(customerId: string) {
  if (botIsReplying(customerId)) return;
  updateState((state) => {
    addMessage(state, customerId, "customer", "Main menu");
    startFromMenu(state.conversations[customerId]);
  });

  replyAsBot(customerId, (state) => {
    addMessage(state, customerId, "bot", botText(state, "menuPrompt"));
  });
}

export function repliesLeftAfterRejection(state: AppState, customerId: string) {
  const order = state.orders.filter((item) => item.customerId === customerId && item.status === "rejected").sort((a, b) => (b.reviewedAt ?? 0) - (a.reviewedAt ?? 0))[0];
  if (!order) return 0;

  // Counted from the rejection only: a message from the admin does not open another reply.
  const since = order.reviewedAt ?? 0;
  const sent = state.messages.filter((message) => message.customerId === customerId && message.sender === "customer" && message.kind === "text" && message.createdAt > since).length;
  return Math.max(0, state.settings.limits.repliesAfterRejection - sent);
}

export async function sendRejectionReply(customerId: string, text: string, screenshot?: string): Promise<string | null> {
  const upload = await uploadOptional(customerId, screenshot);
  if (!upload) return SCREENSHOT_NOT_SENT;
  const screenshotPath = upload.path;

  const refusal = await saveNow((state) => {
    addMessage(state, customerId, "customer", text);
    if (screenshotPath) addMessage(state, customerId, "customer", "Screenshot", { kind: "image", image: screenshotPath });
    state.conversations[customerId].unreadByAdmin += 1;
    notifyAdmin(state, { kind: "payment", title: "Reply to a rejected payment", body: `${findCustomerTitle(state, customerId)} · ${text.slice(0, 70)}`, customerId });
  });
  return refusal ? NOT_SENT : null;
}

