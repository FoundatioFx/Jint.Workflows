// A job that runs every day, forever. Instead of looping (and growing the
// journal), each day ends with continueAsNew, which starts a fresh run with
// an empty journal and the arguments you pass.
async function main(topic, day = 1) {
    const headlines = await fetchHeadlines(topic);
    const summary = await askLLM(`Summarize these headlines: ${headlines.map(h => h.title).join('; ')}`);
    await sendEmail('team@example.com', `${topic} digest, day ${day}`, summary);

    await sleep('1d');
    continueAsNew(topic, day + 1);
}
