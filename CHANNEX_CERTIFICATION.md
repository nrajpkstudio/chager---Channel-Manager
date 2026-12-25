# Channex certification answers

Results from Channex's test system on 25 December 2026, for the [certification form](https://forms.gle/xA8F3eSYBPBd8apYA). Every price, rule and room count was read back from Channex and matched.

## About Guestfrom

| Question                          | Answer                                                                                                                              |
| --------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| Product name                      | Guestfrom                                                                                                                           |
| Contact person name and email     | Yours to fill in                                                                                                                    |
| Multiple room types per property  | Yes                                                                                                                                 |
| Multiple rate plans per room type | Yes                                                                                                                                 |
| Restrictions supported            | Availability, Rate, Min Stay Arrival, Max Stay, Closed To Arrival, Closed To Departure, Stop Sell. Leave Min Stay Through unticked. |
| Card details needed with bookings | No                                                                                                                                  |
| PCI certified                     | No                                                                                                                                  |
| Can you stay in rate limits       | Yes. A queue sends at most ten updates a minute for each property.                                                                  |
| Do you agree to only send changes | Yes. A full update goes out when a property is connected or someone asks for it, and at most once a night.                          |

## Test property

| Field                             | ID                                     |
| --------------------------------- | -------------------------------------- |
| Property                          | `ae91607b-340f-479e-b5d9-b04a2e234e6e` |
| Twin Room                         | `5d0cd4f4-d246-4091-aada-3fe2c75dcd55` |
| Twin Room, Best Available Rate    | `5a3f03c9-9e9f-4b13-b58f-def87b1f18bb` |
| Twin Room, Bed & Breakfast Rate   | `c0bfc534-e6c1-4800-a479-1d39ef535197` |
| Double Room                       | `22cb313a-baf5-4897-947c-f02eab90cada` |
| Double Room, Best Available Rate  | `aba4959a-3793-402c-a39d-c64879e66011` |
| Double Room, Bed & Breakfast Rate | `7c064345-0110-4fbc-a50b-efe83ccfc824` |

## Test results

All of these apply to Guestfrom, so answer Yes to "Is this test case applicable".

| Test                                | IDs from Channex                                                                 |
| ----------------------------------- | -------------------------------------------------------------------------------- |
| 1. Full sync, 500 days in two calls | `339f59ac-cd3c-4900-b03b-5db9bc68f61b`<br>`6c74635b-555b-482b-ab0b-cbe144b19483` |
| 2. Single date, single rate         | `a89f6cdf-668f-43a0-83c3-0abf28a923ee`                                           |
| 3. Single date, multiple rates      | `60bb5e58-4b01-4b15-878a-bf5023d0cdee`                                           |
| 4. Multiple dates, multiple rates   | `9c14e5b1-6f6c-42b7-b17f-315976084b97`                                           |
| 5. Min stay                         | `2122329f-c6c8-4226-8b89-74f487e9bb10`                                           |
| 6. Stop sell                        | `acb87f2e-07a2-4aa1-9966-7cdc6cedc8e5`                                           |
| 7. Multiple restrictions            | `8319c83b-3515-41d9-b08d-f114f9261bcd`                                           |
| 8. Half-year update                 | `3ed5d73c-4352-4b47-b4bf-7e1eb052dbf9`                                           |
| 9. Single date availability         | `ee43d101-b81b-4e91-9463-04e807a0980e`<br>`df6fcd8c-6d87-491e-a444-ea6ec92dfbc1` |
| 10. Multiple date availability      | `02a31cd0-3b16-4f10-b465-4dffa724d9b8`<br>`f945f5ce-1368-4fef-81d2-5e13ce3aaf72` |

| Test 11. Booking receiving | ID                                     |
| -------------------------- | -------------------------------------- |
| Booking                    | `d759da10-76d9-4fa2-8e55-8e69e6f31a83` |
| New revision               | `17a2286a-21cf-4830-875c-0b5f30c12bde` |
| Modified revision          | `7f0425e9-2192-408a-9faf-fc81b4f3b005` |
| Cancelled revision         | `2a2645ea-f878-4d8f-ba5f-f605f84d13d6` |

## How the tests were run

- Tests 2 to 8 and 10 were entered in Guestfrom's own screens: **Change prices** and **Block dates**.
- Test 9 used two bookings. They were sent as the same request the booking form makes, with the manager's permission to go below the shortest stay that test 8 had just set.
- The booking in test 11 came from Channex's **Booking CRS** app on the test system. The first notice was collected by the worker by itself. The change and the cancellation were collected by running that same step by hand. Notices sent straight to Guestfrom (webhooks) were not tested, because Channex cannot reach a computer at home.

## For the screen-share

Test 9 comes after test 8, which sets a shortest stay of two nights, and the booking form then refuses a one-night stay. Use **Block dates** for one night instead. It lowers the room count in the same way.
