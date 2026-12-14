// A week-long onboarding sequence. Each sleep() suspends the run; your host
// stores the state and resumes it when the timer is due.
const DAY = 24 * 60 * 60 * 1000;

async function main(userId) {
    const user = await getUser(userId);
    await sendEmail(user.email, 'Welcome aboard', `Hi ${user.name}, here's how to get started.`);

    await sleep('3d');

    // Date.now() is workflow time, so replays see the same value.
    const since = new Date(Date.now() - 3 * DAY).toISOString();
    if (await hasLoggedInSince(user.id, since)) {
        await sendEmail(user.email, 'Three tips for power users', 'Keyboard shortcuts, saved views and the API.');
    } else {
        await sendEmail(user.email, 'Need a hand?', 'Reply to this email and a person will help you get set up.');
    }

    await sleep('4d');
    await sendEmail(user.email, 'Your trial ends tomorrow', 'Pick a plan to keep your data.');
    return 'drip complete';
}
