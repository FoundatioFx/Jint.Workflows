// The common agent patterns as plain async code: routing, parallel steps,
// an evaluate-and-revise loop, and a person approving anything that costs money.
async function main(request) {
    // Routing: decide what kind of request this is.
    const kind = await classify(request.message, ['shipping', 'billing']);

    // Parallel steps: independent work runs at the same time.
    const [order, plan] = await Promise.all([
        lookupOrder(request.orderId),
        askLLM(`Make a plan for this ${kind} request: ${request.message}`),
    ]);
    console.log('Plan:', plan);

    // Evaluate and revise until the draft is good enough.
    let draft = await askLLM(`Draft a reply. The order is ${order.status}, arriving in ${order.etaDays} days.`);
    for (let round = 1; round <= 3; round++) {
        const review = await scoreDraft(draft);
        console.log(`Round ${round}: ${review.score}/10, ${review.feedback}`);
        if (review.score >= 8) break;
        draft = await askLLM(`Revise this draft: "${draft}" Feedback: ${review.feedback}`);
    }

    // A person approves the refund. No answer in a day means no refund.
    if (order.status === 'delayed') {
        const approved = await waitForEvent('approve-refund', { timeout: '1d' }).catch(() => false);
        if (approved) {
            await refundOrder(order.id, 500);
            draft += ' We have refunded your shipping.';
        }
    }

    await sendEmail(request.customer, 'About your order', draft);
    return { kind, draft };
}
