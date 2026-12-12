# Préparation Stripe — ALIXRINE CONCEPT

Ce dossier est préparé sur la branche `stripe-checkout-preparation`; il ne modifie pas encore le site public `main`.

## Fonction préparée
`supabase/functions/create-checkout-session/index.ts` crée une session Stripe Checkout en mode carte bancaire. La fonction relit les produits dans Supabase et recalcule les prix (prix promo valable si inférieur au prix normal), vérifie l'existence des articles et le stock. Les clés secrètes ne sont pas incluses dans le code.

## Secrets à définir dans Supabase
Dans le projet AlixrineConcept, les secrets de la fonction devront inclure :
- `STRIPE_SECRET_KEY` : clé secrète Stripe (à ne jamais mettre dans GitHub ou le navigateur).
- `SUPABASE_URL` et `SUPABASE_SERVICE_ROLE_KEY` : généralement disponibles automatiquement en Edge Functions; vérifier la configuration du projet.

Ne pas publier/déployer cette préparation en production avant d'avoir fini les étapes ci-dessous.

## Étapes restant à réaliser
1. Définir les secrets Stripe côté Supabase, puis déployer la fonction.
2. Ajouter un panier au storefront et le bouton « Payer » appelant la fonction.
3. Choisir les règles de livraison et les frais (Mondial Relay / retrait sur rendez-vous); ils ne sont pas encore inclus dans la session.
4. Mettre en place et tester un webhook Stripe vérifié pour confirmer le paiement et mettre à jour le stock de façon fiable. Le stock n'est pas encore décrémenté dans cette fonction.
5. Ajouter une page/état de confirmation et effectuer des tests Stripe en mode test.
6. Tester tous les scénarios avant de fusionner la branche vers `main`.

## Attention
Le code est un socle de préparation, pas un checkout complet en production. La création d'une session de paiement ne suffit pas à confirmer une commande : le webhook Stripe est nécessaire.
