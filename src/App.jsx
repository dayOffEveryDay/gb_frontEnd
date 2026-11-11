import { useEffect } from 'react';
import { BrowserRouter } from 'react-router-dom';
import AppRoutes from './AppRoutes';
import { listenForLineLoginReturn } from './api';

export default function App() {
  useEffect(listenForLineLoginReturn, []);

  return <BrowserRouter><AppRoutes /></BrowserRouter>;
}
