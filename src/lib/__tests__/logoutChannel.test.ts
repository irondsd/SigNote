/** @jest-environment node */
type LogoutChannel = typeof import('@/lib/logoutChannel');

/** Each load is its own module instance, as it is in a separate tab. */
function openTab(): LogoutChannel {
  let tab!: LogoutChannel;
  jest.isolateModules(() => {
    tab = jest.requireActual('@/lib/logoutChannel');
  });
  return tab;
}

it('reaches other tabs but not the one that signed out', async () => {
  const [here, elsewhere] = [openTab(), openTab()];
  const heardHere = jest.fn();
  const closeHere = here.onLogoutElsewhere(heardHere);
  let closeElsewhere!: () => void;
  const next = () =>
    new Promise((resolve) => {
      closeElsewhere?.();
      closeElsewhere = elsewhere.onLogoutElsewhere(resolve);
    });

  try {
    let heard = next();
    here.announceLogout();
    expect(await heard).toEqual({ preserveDraft: false });

    heard = next();
    here.announceLogout({ preserveDraft: true });
    expect(await heard).toEqual({ preserveDraft: true });

    // Messages arrive in order, so one from another tab arriving here proves
    // this tab's own two were delivered and ignored rather than still pending.
    const fromElsewhere = new Promise((resolve) => heardHere.mockImplementation(resolve));
    elsewhere.announceLogout();
    await fromElsewhere;
    expect(heardHere).toHaveBeenCalledTimes(1);
  } finally {
    closeHere();
    closeElsewhere();
  }
});
