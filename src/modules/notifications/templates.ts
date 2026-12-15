export type Template = 'refund_recorded' | 'order_placed' | 'payment_received' | 'status_changed' | 'needs_refund' | 'payment_unverified' | 'rma_requested' | 'rma_decided' | 'question_received' | 'low_stock' | 'back_in_stock';

export interface OrderNotice {
  number: string;
  status: string;
  totalCents: number;
  totalKhr: number;
  contactName: string;
  contactPhone: string;
  contactChannel: string;
  fulfillment: string;
  items: { name: string; size: string; qty: number }[];
  reason?: string;
  /** For a wrong-amount payment: what the customer actually paid. */
  paidCents?: number;
  rma?: { number: string; resolution: string; status: string; refundCents: number; creditCents?: number; decisionNote: string | null; itemCount: number };
  question?: { productName: string; authorName: string; text: string };
  /** Sizes that are running out (low_stock). */
  lowStock?: { name: string; size: string; left: number }[];
  /** Sizes that also ran low but did not fit in the message. */
  lowStockMore?: number;
  /** A cancelled order: money to refund (it was paid) and store credit given back. */
  cancelled?: { refundCents: number; creditBackCents: number };
  /** A size a customer asked to hear about is back (back_in_stock). */
  backInStock?: { name: string; size: string; url: string };
}

export function escapeHtml(input: string): string {
  return input.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;').replaceAll("'", '&#39;');
}

const usd = (cents: number) => `$${(cents / 100).toFixed(2)}`;
const riel = (khr: number) => `${khr.toLocaleString('en-US')}៛`;
const words = (status: string) => status.replaceAll('_', ' ');
const itemLines = (n: OrderNotice) => n.items.map((i) => `• ${i.name} (${i.size}) × ${i.qty}`);

const STATUS_COPY: Record<string, string> = {
  confirmed: 'Your order is confirmed and being prepared.',
  printing: 'Your shirt is being printed.',
  ready_for_pickup: 'Your order is ready to collect from the store.',
  out_for_delivery: 'Your order is out for delivery.',
  delivered: 'Your order has been delivered.',
  completed: 'Your order is complete. Thank you!',
  cancelled: 'Your order was cancelled.',
  expired: 'Your order expired because payment was not received in time.',
};

/**
 * Plain, short messages; HTML is escaped and only used for email. `audience` is who reads it: the shop's own
 * Telegram chat ('ops'), or the customer (email, or their Telegram chat after "Get updates on Telegram").
 */
export function render(template: Template, n: OrderNotice, channel: 'telegram' | 'email', audience: 'ops' | 'customer' = channel === 'email' ? 'customer' : 'ops'): { subject: string; text: string; html?: string } {
  const customer = audience === 'customer';
  let subject: string;
  let lines: string[];
  switch (template) {
    case 'order_placed':
      subject = `New order ${n.number}`;
      lines = [
        `🛒 New order ${n.number} (awaiting payment)`,
        `${usd(n.totalCents)} · ${riel(n.totalKhr)} · ${n.fulfillment}`,
        `Contact: ${n.contactName} ${n.contactPhone} via ${n.contactChannel}`,
        ...itemLines(n),
      ];
      break;
    case 'payment_received':
      subject = customer ? `Payment received for order ${n.number}` : `Paid: ${n.number}`;
      lines =
        customer
          ? [`Hi ${n.contactName},`, `We received your payment of ${usd(n.totalCents)} for order ${n.number}.`, ...itemLines(n), n.fulfillment === 'pickup' ? 'We will let you know when it is ready to collect from the store.' : 'We will contact you when it is on its way.']
          : [`✅ Paid ${n.number}: ${usd(n.totalCents)} · ${n.fulfillment}`, `Contact: ${n.contactName} ${n.contactPhone} via ${n.contactChannel}`, ...itemLines(n)];
      break;
    case 'status_changed':
      subject = `Order ${n.number}: ${words(n.status)}`;
      lines = [
        `Hi ${n.contactName},`,
        STATUS_COPY[n.status] ?? `Your order ${n.number} is now ${words(n.status)}.`,
        ...(n.cancelled?.refundCents ? [`We will refund ${usd(n.cancelled.refundCents)} to your original payment method.`] : []),
        ...(n.cancelled?.creditBackCents ? [`The ${usd(n.cancelled.creditBackCents)} store credit you used is back on your account.`] : []),
        `Order ${n.number} · status: ${words(n.status)}`,
      ];
      break;
    case 'rma_requested': {
      const r = n.rma!;
      subject = `Return request ${r.number}`;
      lines = [`↩️ Return request ${r.number} for order ${n.number}: ${words(r.resolution)}, ${r.itemCount} item(s)${r.refundCents ? `, ${usd(r.refundCents)}` : ''}.`, `Contact: ${n.contactName} ${n.contactPhone} via ${n.contactChannel}`];
      break;
    }
    case 'rma_decided': {
      const r = n.rma!;
      subject = `Your return ${r.number} was ${r.status}`;
      const what =
        r.status === 'approved'
          ? r.resolution === 'size_exchange'
            ? 'Your size exchange is approved; we will contact you to hand over the new size.'
            : r.resolution === 'store_credit'
              ? `Your return is approved; ${usd(r.refundCents)} store credit will be issued to you.`
              : r.creditCents
                ? r.creditCents >= r.refundCents
                  ? `Your return is approved; ${usd(r.refundCents)} is back on your store credit, as you paid with store credit.`
                  : `Your return is approved; ${usd(r.refundCents - r.creditCents)} will be refunded to your original payment method and ${usd(r.creditCents)} is back on your store credit (the part you paid with store credit).`
                : `Your return is approved; ${usd(r.refundCents)} will be refunded to your original payment method.`
          : `Your return request was not accepted${r.decisionNote ? `: ${r.decisionNote}` : '.'}`;
      lines = [`Hi ${n.contactName},`, what, `Return ${r.number} · order ${n.number}`];
      break;
    }
    case 'question_received': {
      const qn = n.question!;
      subject = `New question: ${qn.productName}`;
      lines = [`❓ New product question on ${qn.productName} from ${qn.authorName}:`, qn.text, 'Answer it in the admin area.'];
      break;
    }
    case 'low_stock': {
      const list = n.lowStock ?? [];
      const more = n.lowStockMore ?? 0;
      subject = `Low stock: ${list.length + more} size(s)`;
      lines = [
        `📦 Running low (${list.length + more}):`,
        ...list.map((i) => `• ${i.name} (${i.size}): ${i.left} left`),
        ...(more > 0 ? [`…and ${more} more: see Admin → Reorder.`] : []),
        'Restock in Admin → Stock.',
      ];
      break;
    }
    case 'back_in_stock': {
      const b = n.backInStock!;
      subject = `Back in stock: ${b.name}`;
      lines = [`🎉 Good news! ${b.name} in ${b.size} is back in stock.`, `Grab it before it goes again: ${b.url}`, 'Sport Heaven'];
      break;
    }
    case 'payment_unverified':
      subject = `⚠️ Check payment: ${n.number}`;
      lines = [`⚠️ Order ${n.number} expired but PayWay could not be reached to confirm it was unpaid.`, `Check ${usd(n.totalCents)} for this order in the PayWay portal; if it was paid, refund or contact the customer.`, `Contact: ${n.contactName} ${n.contactPhone} via ${n.contactChannel}`];
      break;
    case 'refund_recorded':
      subject = `Refund recorded for order ${n.number}`;
      lines = [
        `We've recorded a refund for order ${n.number}. If you haven't received it, please contact us with your order number.`,
        `យើងបានកត់ត្រាការសងប្រាក់ជូនអ្នកវិញសម្រាប់ការបញ្ជាទិញលេខ ${n.number}។ បើអ្នកមិនទាន់ទទួលបានប្រាក់ទេ សូមទាក់ទងមកយើង ហើយប្រាប់លេខបញ្ជាទិញរបស់អ្នក។`,
      ];
      break;
    case 'needs_refund':
      subject = `🔴 URGENT refund needed: ${n.number}`;
      lines = [`🔴 URGENT: order ${n.number} needs a refund (${usd(n.paidCents ?? n.totalCents)}).`, `Reason: ${n.reason ?? 'see the order timeline'}`, `Contact: ${n.contactName} ${n.contactPhone} via ${n.contactChannel}`];
      break;
  }
  const text = lines.join('\n');
  if (channel !== 'email') return { subject, text };
  const html = `<div style="font-family:sans-serif">${lines.map((l) => `<p>${escapeHtml(l)}</p>`).join('')}<p>Sport Heaven</p></div>`;
  return { subject, text, html };
}
