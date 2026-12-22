// Steps run once and their results are journaled. sleep() and waitForEvent()
// suspend the run: the state is saved as JSON and the engine is thrown away.
// Resuming replays the script from the top, using the journal instead of
// calling the steps again.
async function main(userId) {
    const user = await getUser(userId);
    console.log(`Hello, ${user.name}!`);

    await sleep('1h');
    console.log('An hour later…');

    const color = await waitForEvent('favorite-color');
    return `${user.name} likes ${color}`;
}
