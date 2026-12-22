// The payment gateway is down for maintenance. chargeCard throws a
// RetryableStepException, so the run suspends and retries the step later,
// even if the process restarts in between. The receipt is sent exactly once.
async function main(order) {
    const charge = await chargeCard(order.customerId, order.amountCents);
    console.log(`Charged on attempt ${charge.attempt}`);

    await sendEmail(order.email, 'Your receipt', `We charged $${(order.amountCents / 100).toFixed(2)}.`);
    return charge;
}
