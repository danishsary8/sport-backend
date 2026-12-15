import { describe, expect, it } from 'vitest';
import { render, type OrderNotice } from '../../src/modules/notifications/templates.js';

const notice: OrderNotice = {
  number: 'SC-2611-7Q4K9',
  status: 'confirmed',
  totalCents: 5250,
  totalKhr: 215300,
  contactName: '<script>x</script>',
  contactPhone: '+85512345678',
  contactChannel: 'telegram',
  fulfillment: 'delivery',
  items: [{ name: 'Cambodia Home Jersey', size: 'M', qty: 2 }],
};

describe('notification templates', () => {
  it('writes a payment-received email with the number and total, escaped', () => {
    const m = render('payment_received', notice, 'email');
    expect(m.subject).toContain('SC-2611-7Q4K9');
    expect(m.text).toContain('$52.50');
    expect(m.html).toContain('$52.50');
    expect(m.html).not.toContain('<script>');
    expect(m.html).toContain('&lt;script&gt;');
  });

  it('tells a pickup customer the order will be ready to collect, not that it is on its way', () => {
    expect(render('payment_received', notice, 'email').text).toContain('when it is on its way');
    const pickup = render('payment_received', { ...notice, fulfillment: 'pickup' }, 'email').text;
    expect(pickup).not.toContain('on its way');
    expect(pickup).toContain('ready to collect');
  });

  it('tells the customer of a cancelled paid order what comes back to them', () => {
    const plain = render('status_changed', { ...notice, status: 'cancelled' }, 'email').text;
    expect(plain).toContain('Your order was cancelled.');
    expect(plain).not.toContain('refund');
    const paid = render('status_changed', { ...notice, status: 'cancelled', cancelled: { refundCents: 5250, creditBackCents: 1000 } }, 'telegram', 'customer').text;
    expect(paid).toContain('We will refund $52.50 to your original payment method.');
    expect(paid).toContain('The $10.00 store credit you used is back on your account.');
  });

  it('marks refund alerts as urgent for ops', () => {
    const m = render('needs_refund', { ...notice, reason: 'paid after expiry; stock gone' }, 'telegram');
    expect(m.text.startsWith('🔴 URGENT')).toBe(true);
    expect(m.text).toContain('paid after expiry');
  });

  it('gives ops the contact details and items for a new order', () => {
    const m = render('order_placed', notice, 'telegram');
    expect(m.text).toContain('+85512345678');
    expect(m.text).toContain('telegram');
    expect(m.text).toContain('Cambodia Home Jersey (M) × 2');
  });

  it('tells the customer the new status in plain words', () => {
    expect(render('status_changed', { ...notice, status: 'out_for_delivery' }, 'email').text).toContain('out for delivery');
  });
  it('tells the customer which part of an approved refund is money and which is store credit', () => {
    const rma = { number: 'RMA-2611-AAAA', resolution: 'refund', status: 'approved', refundCents: 5000, decisionNote: null, itemCount: 1 };
    expect(render('rma_decided', { ...notice, rma }, 'email').text).toContain('$50.00 will be refunded to your original payment method.');
    const split = render('rma_decided', { ...notice, rma: { ...rma, creditCents: 4000 } }, 'email').text;
    expect(split).toContain('$10.00 will be refunded to your original payment method and $40.00 is back on your store credit');
    const allCredit = render('rma_decided', { ...notice, rma: { ...rma, creditCents: 5000 } }, 'email').text;
    expect(allCredit).toContain('$50.00 is back on your store credit');
    expect(allCredit).not.toContain('original payment method');
  });
});

it.each(['email', 'telegram'] as const)('keeps refund updates bilingual and private on %s', (channel) => {
  const message = render('refund_recorded', { ...notice, reason: 'internal note' }, channel, 'customer');
  expect(message.text).toContain(notice.number);
  expect(message.text).toContain('recorded a refund');
  expect(message.text).toContain('សងប្រាក់');
  expect(JSON.stringify(message)).not.toContain('internal note');
  expect(JSON.stringify(message)).not.toContain(notice.contactPhone);
});
