# Using a separate Winix account

Winix allows one active session per account. If Homebridge signs in with the same account as the Winix app on your phone, each one keeps logging the other out.

The fix is a second Winix account that only Homebridge uses, with your purifiers shared to it. It takes a few minutes and you only do it once.

## 1. Create a second Winix account

It needs its own email address.

- **Gmail:** add `+homebridge` before the `@`, like `you+homebridge@gmail.com`. Mail still arrives in your normal inbox.
- **Other providers:** use any other email address you have.

## 2. Sign in to the new account once

Open the Winix app, sign in with the new account, then sign out. Winix doesn't finish creating the account until it has signed in, and sharing fails with **User is Not Registered** if you skip this.

## 3. Share each purifier

Sign back in to your **main** account in the Winix app. Then, for every purifier:

1. Open **Device Setting**.
2. Select **Device Sharing**.
3. Enter the new account's email and press **Add User**.

<img width="200" alt="The Device Setting tile in the Winix app" src="https://github.com/regaw-leinad/homebridge-winix-purifiers/assets/395354/a073f0e5-a802-43a7-8c96-e3bba85d82d1">&nbsp;
<img width="250" alt="The Device Sharing option" src="https://github.com/regaw-leinad/homebridge-winix-purifiers/assets/395354/1b1bd50f-073a-4994-931f-0508f4a0a033">&nbsp;
<img width="250" alt="Adding a user by email" src="https://github.com/regaw-leinad/homebridge-winix-purifiers/assets/395354/0dd45b01-122c-4b1f-b6f9-1099b13756b0">

Sharing is per purifier, so one you skip won't show up in Homebridge.

## 4. Sign in to the plugin with the new account

In the plugin's settings in the Homebridge UI, sign in with the new account's email and password. Keep using your main account in the Winix app.

## Something not working?

**User is Not Registered** when sharing: the new account hasn't signed in yet. Do step 2, then share again.

**A purifier is missing in Homebridge:** it wasn't shared to the new account. Repeat step 3 for it.
