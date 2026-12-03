using System;
using System.Diagnostics;
using System.IO;
using System.Windows.Forms;

namespace MintyMobilesLauncher
{
    static class Program
    {
        [STAThread]
        static void Main()
        {
            try
            {
                string baseDir = AppDomain.CurrentDomain.BaseDirectory;
                string exePath = Path.Combine(baseDir, "release", "Minty Mobiles-win32-x64", "Minty Mobiles.exe");
                
                if (!File.Exists(exePath))
                {
                    MessageBox.Show("Minty Mobiles binary not found at:\n" + exePath, "Minty Mobiles", MessageBoxButtons.OK, MessageBoxIcon.Error);
                    return;
                }

                ProcessStartInfo psi = new ProcessStartInfo();
                psi.FileName = exePath;
                psi.WorkingDirectory = Path.GetDirectoryName(exePath);
                psi.UseShellExecute = true;
                Process.Start(psi);
            }
            catch (Exception ex)
            {
                MessageBox.Show("Error launching Minty Mobiles:\n" + ex.Message, "Minty Mobiles", MessageBoxButtons.OK, MessageBoxIcon.Error);
            }
        }
    }
}
