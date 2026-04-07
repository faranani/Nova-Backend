const express = require('express');

const app = express();
app.use(express.json());

app.get('/incidents', (req, res) => {
  res.json({ incidents: [] }); // Placeholder
});

const PORT = process.env.PORT || 3006;
app.listen(PORT, () => console.log(`Admin service listening on port ${PORT}`));