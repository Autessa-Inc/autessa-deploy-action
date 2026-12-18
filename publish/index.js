// Entry point of the Marketplace publish action (Autessa-Inc/autessa-deploy-action/publish).
// It runs the same bundle as the deploy action, in publish mode.
process.env['AUTESSA_ACTION'] = 'publish';
await import('../dist/index.js');
