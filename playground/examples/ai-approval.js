// An LLM drafts a reply, a person reviews it, and only then is it sent.
// The run waits for the review without holding a thread or a process,
// for minutes or days, and gives up after three days.
async function main(ticket) {
    const category = await classify(ticket.message, ['shipping', 'billing', 'technical']);
    const draft = await askLLM(`Draft a reply to this ${category} question: "${ticket.message}"`);
    await notifySlack('#support', `Review the reply to ${ticket.customer}:\n${draft}`);

    try {
        const review = await waitForEvent('review', { timeout: '3d' });
        if (!review.approved) {
            return { status: 'rejected', note: review.note };
        }

        const email = await sendEmail(ticket.customer, 'Re: your question', review.edits ?? draft);
        return { status: 'sent', emailId: email.id };
    } catch (err) {
        if (err.name !== 'TimeoutError') throw err;
        await notifySlack('#support-leads', `Nobody reviewed the reply to ${ticket.customer} in 3 days.`);
        return { status: 'escalated' };
    }
}
