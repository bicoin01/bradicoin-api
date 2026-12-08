// routes/developerApi.js
const express = require('express');
const router  = express.Router();
const auth    = require('../middleware/apiAuth');
const ctrl    = require('../controllers/developerController');

// Registro (público — não exige API key)
router.post('/apps', ctrl.registerApp);

// Consulta (pode exigir email pra filtrar; se quiser, aplica auth depois)
router.get('/apps', ctrl.listApps);

// Rotacionar / revogar (deveria exigir admin auth — você já tem middleware/AdminAuth)
router.post('/apps/:id/rotate', ctrl.rotateSecret);
router.delete('/apps/:id',      ctrl.revokeApp);

// Cobranças — exigem API key
router.post('/payments',    auth, ctrl.createPayment);
router.get('/payments/:id', auth, ctrl.getPayment);

module.exports = router;
